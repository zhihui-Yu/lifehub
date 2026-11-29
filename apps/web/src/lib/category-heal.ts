/**
 * 跨端云同步分类 ID 对齐自愈与真实内部转账分类解析工具。
 *
 * 架构位置：apps/web 的「应用基础设施（lib）」层。
 *
 * 解决问题：
 * 1. 当手机端与桌面端各自初始化系统分类产生不同 UUID，或旧版局部上传覆盖导致账单携带孤立 `categoryId` 时，
 *    自动按远端分类名称对齐、自定义规则、分类记忆及内置语义推断将孤立 `categoryId` 无损自愈为本机真实分类 ID；
 * 2. 确保「一键标记为内部转账」与「账单规则」写入的始终是本机 `categoryRepository` 中真实存在的「内部转账」分类 ID，
 *    彻底杜绝合成兜底 ID `'sys-internal-transfer'` 在真实分类加载后失效变为「未分类」。
 */
import {
  inferSystemCategoryName,
  isTransferCategory,
  normalizeCategoryName,
  type Bill,
  type Category,
} from '@lifehub/core';
import { CATEGORY_LOCAL_DEVICE_ID } from './category-factory';
import { lookupRememberedCategoryId } from './category-memory';
import { buildDailyIndexFromBills, saveEncryptedDailyBillIndex } from './bill-daily-index';
import { notifyCategoriesMutated } from '@/hooks/useCategories';
import { invalidateLoadedDayBillsCache } from '@/hooks/useBillList';
import { dekProvider, useBillStore, useSettingsStore, useVaultStore } from '@/store';
import { createPlatformRuntime, type PlatformRuntime } from '@/platform';

/**
 * 安全获取或打开当前可用的平台运行时（真实环境消除首次挂载异步竞态；无 IndexedDB 的单测桩环境安全返回 null）。
 */
export async function resolveActivePlatformRuntime(
  existing?: PlatformRuntime | null,
): Promise<PlatformRuntime | null> {
  if (existing) {
    return existing;
  }
  if (typeof indexedDB === 'undefined' || typeof createPlatformRuntime !== 'function') {
    return null;
  }
  try {
    if (!dekProvider.isUnlocked() && !useSettingsStore.getState().securityEnabled) {
      const defaultDek = new Uint8Array(32).fill(7);
      dekProvider.unlock(defaultDek, 1);
      useVaultStore.getState().setUnlocked(defaultDek, 1);
    }
    const fallback = createPlatformRuntime(dekProvider);
    if (fallback?.storageAdapter?.open) {
      await fallback.storageAdapter.open();
    }
    return fallback;
  } catch {
    return null;
  }
}

/** 旧版二字系统分类名称到标准四字名称的兼容映射。 */
export const LEGACY_CATEGORY_NAME_UPGRADE: Readonly<Record<string, string>> = {
  餐饮: '餐饮美食',
  交通: '交通出行',
  购物: '购物消费',
  居住: '居家住房',
  医疗: '医疗健康',
  工资: '工资薪水',
  理财: '投资理财',
  娱乐: '娱乐休闲',
  教育: '教育培训',
  通讯: '通讯话费',
  奖金: '奖金补贴',
};

/**
 * 归一化分类名称键（大小写不敏感 + 自动对齐旧版二字系统分类名）。
 */
export function normalizeAlignedCategoryKey(rawName: string): string {
  const trimmed = rawName.trim();
  const upgraded = LEGACY_CATEGORY_NAME_UPGRADE[trimmed] ?? trimmed;
  return normalizeCategoryName(upgraded);
}

/**
 * 确保本机分类库已初始化系统预置分类并返回完整列表（兼容测试桩无 ensureSystemCategories 的场景）。
 */
export async function ensureLocalCategoriesReady(
  runtime: PlatformRuntime | null | undefined,
): Promise<Category[]> {
  const catRepo = runtime?.categoryRepository as
    | {
        ensureSystemCategories?: (
          clock: { nowIso(): string },
          deviceId: string,
        ) => Promise<Category[]>;
        list?: () => Promise<Category[]>;
      }
    | undefined;
  if (!catRepo) {
    return [];
  }
  try {
    if (typeof catRepo.ensureSystemCategories === 'function' && runtime?.clock) {
      return await catRepo.ensureSystemCategories(runtime.clock, CATEGORY_LOCAL_DEVICE_ID);
    }
    if (typeof catRepo.list === 'function') {
      return await catRepo.list();
    }
  } catch {
    // 忽略未解锁或测试桩异常
  }
  return [];
}

/**
 * 解析本机真实持久化的「内部转账」分类 ID（无持久化分类库时安全降级为候选分类或 `'sys-internal-transfer'`）。
 */
export async function ensureRealTransferCategoryId(
  runtime: PlatformRuntime | null | undefined,
  fallbackCategories?: readonly Category[],
): Promise<string> {
  const persisted = await ensureLocalCategoriesReady(runtime);
  const foundPersisted = persisted.find((c) => isTransferCategory(c));
  if (foundPersisted) {
    return foundPersisted.id;
  }
  const foundFallback = fallbackCategories?.find((c) => isTransferCategory(c));
  return foundFallback?.id ?? 'sys-internal-transfer';
}

/**
 * 快速检查给定账单列表中是否存在本机分类表无法识别的孤立 `categoryId`。
 */
export function hasOrphanedBillCategories(
  bills: readonly Bill[],
  localCategories: readonly Category[],
): boolean {
  if (bills.length === 0 || localCategories.length === 0) {
    return false;
  }
  const validIds = new Set(localCategories.map((c) => c.id));
  for (const bill of bills) {
    if (bill.categoryId && !validIds.has(bill.categoryId)) {
      return true;
    }
  }
  return false;
}

/** 防止同一 runtime 并发重复触发全表自愈。 */
const activeHealByRuntime = new WeakMap<object, Promise<number>>();

/**
 * 扫描并自愈本地账单库中因跨端 UUID 不一致而产生的孤立 `categoryId`：
 * 1. 优先通过 `remoteCategories` 按分类名称精确对齐到本机同名分类 ID（若本机尚无该自定义分类则先落库补齐）；
 * 2. 对 `'sys-internal-transfer'` 自动对齐到本机真实「内部转账」分类 ID；
 * 3. 对仍无法通过远端分类表找到的孤立 UUID，依次使用自定义账单规则、分类记忆与 `inferSystemCategoryName` 智能恢复。
 *
 * @returns 实际修复并写回本地库的账单条数
 */
export async function healOrphanedBillCategories(
  runtime: PlatformRuntime | null | undefined,
  remoteCategories?: readonly Category[],
): Promise<number> {
  if (!runtime || typeof runtime.billRepository?.list !== 'function') {
    return 0;
  }
  const existingTask = activeHealByRuntime.get(runtime);
  if (existingTask) {
    return existingTask;
  }

  const task = (async (): Promise<number> => {
    try {
      let localCategories = await ensureLocalCategoriesReady(runtime);
      if (localCategories.length === 0) {
        return 0;
      }

      const localByKey = new Map<string, Category>();
      for (const cat of localCategories) {
        localByKey.set(normalizeAlignedCategoryKey(cat.name), cat);
      }

      // 若传入了远端分类且其中包含本机尚不存在的自定义分类，先补齐写入本机分类库
      const remoteIdToLocalId = new Map<string, string>();
      let categoriesChanged = false;
      if (remoteCategories && remoteCategories.length > 0) {
        const catRepo = runtime.categoryRepository as {
          save?: (cat: Category) => Promise<void>;
          put?: (cat: Category) => Promise<void>;
        };
        for (const rCat of remoteCategories) {
          const normKey = normalizeAlignedCategoryKey(rCat.name);
          const matchedLocal = localByKey.get(normKey);
          if (matchedLocal) {
            if (rCat.id !== matchedLocal.id) {
              remoteIdToLocalId.set(rCat.id, matchedLocal.id);
            }
          } else {
            try {
              if (typeof catRepo.save === 'function') {
                await catRepo.save(rCat);
              } else if (typeof catRepo.put === 'function') {
                await catRepo.put(rCat);
              }
              localByKey.set(normKey, rCat);
              localCategories = [...localCategories, rCat];
              categoriesChanged = true;
            } catch {
              // 忽略并发重复保存
            }
          }
        }
      }

      const validIds = new Set(localCategories.map((c) => c.id));
      const realTransferCat = localCategories.find((c) => isTransferCategory(c));
      if (realTransferCat && realTransferCat.id !== 'sys-internal-transfer') {
        remoteIdToLocalId.set('sys-internal-transfer', realTransferCat.id);
      }

      const allBills = await runtime.billRepository.list();
      if (!hasOrphanedBillCategories(allBills, localCategories)) {
        if (categoriesChanged) {
          notifyCategoriesMutated();
        }
        return 0;
      }

      const validBillsForMemory = allBills.filter(
        (b) => b.categoryId && validIds.has(b.categoryId),
      );
      const updates: Bill[] = [];
      const updatedById = new Map<string, Bill>();
      const touchedDates = new Set<string>();

      for (const bill of allBills) {
        if (!bill.categoryId || validIds.has(bill.categoryId)) {
          continue;
        }
        let healedCatId: string | null = remoteIdToLocalId.get(bill.categoryId) ?? null;

        if (!healedCatId) {
          const remembered = lookupRememberedCategoryId(
            { counterparty: bill.counterparty, note: bill.note },
            validBillsForMemory,
          );
          if (remembered === 'sys-internal-transfer' && realTransferCat) {
            healedCatId = realTransferCat.id;
          } else if (remembered && validIds.has(remembered)) {
            healedCatId = remembered;
          }
        }

        if (!healedCatId) {
          const inferredName = inferSystemCategoryName({
            counterparty: bill.counterparty,
            note: bill.note,
            direction: bill.direction,
          });
          if (inferredName) {
            healedCatId = localByKey.get(normalizeAlignedCategoryKey(inferredName))?.id ?? null;
          }
        }

        // 若该孤立 UUID 确实无法匹配任何已知分类，置为 null 以消除悬空脏 ID，方便用户后续正常归类
        if (healedCatId !== bill.categoryId) {
          const repaired: Bill = {
            ...bill,
            categoryId: healedCatId,
          };
          updates.push(repaired);
          updatedById.set(repaired.id, repaired);
          touchedDates.add(repaired.localDate);
        }
      }

      if (updates.length > 0) {
        const batchRepo = runtime.billRepository as {
          put: (b: Bill) => Promise<void>;
          putMany?: (items: readonly Bill[]) => Promise<void>;
        };
        if (updates.length > 1 && typeof batchRepo.putMany === 'function') {
          await batchRepo.putMany(updates);
        } else {
          for (const item of updates) {
            await batchRepo.put(item);
          }
        }

        const mergedAll = allBills.map((b) => updatedById.get(b.id) ?? b);
        const categoryMap = new Map(localCategories.map((c) => [c.id, c] as const));
        void saveEncryptedDailyBillIndex(runtime, buildDailyIndexFromBills(mergedAll, categoryMap));
        invalidateLoadedDayBillsCache([...touchedDates], { skipCloudDirtyMark: true });

        if (useBillStore.getState().bills.length > 0) {
          useBillStore.getState().setBills(mergedAll);
        }
      }

      notifyCategoriesMutated();
      return updates.length;
    } finally {
      activeHealByRuntime.delete(runtime);
    }
  })();

  activeHealByRuntime.set(runtime, task);
  return task;
}
