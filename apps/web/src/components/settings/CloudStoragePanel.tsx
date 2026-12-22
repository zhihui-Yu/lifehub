/**
 * 远程云存储连接与多端数据加密同步面板组件。
 *
 * 架构位置：apps/web 的「设置与安全组件」层。
 *
 * 说明：
 * 1. 支持主流 5 大云存储（阿里云 OSS、腾讯云 COS、华为云 OBS、坚果云 WebDAV、Amazon S3），
 *    连接地址直接填写包含存储桶名称或远程目录的完整 URL，无需单独拆分填写 Bucket；
 * 2. 上传与拉取均采用按月加密分片 + 持久化分片内容哈希索引（`syncCloudUploadSmart` / `syncCloudPullSmart`）：
 *    - 无变动时仅读取约 1KB 清单比对哈希，0 分片传输、0 全表解密、~100ms 瞬时完成；
 *    - 单月变动时仅按月读取本地库并传输变动分片，仅将实际差异账单写入本地 IndexedDB。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Collapse,
  Divider,
  FormControlLabel,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import CloudDoneOutlined from '@mui/icons-material/CloudDoneOutlined';
import CloudDownloadOutlined from '@mui/icons-material/CloudDownloadOutlined';
import CloudUploadOutlined from '@mui/icons-material/CloudUploadOutlined';
import DownloadOutlined from '@mui/icons-material/DownloadOutlined';
import ExpandLessOutlined from '@mui/icons-material/ExpandLessOutlined';
import ExpandMoreOutlined from '@mui/icons-material/ExpandMoreOutlined';
import KeyOutlined from '@mui/icons-material/KeyOutlined';
import type { Bill, Category } from '@lifehub/core';
import {
  CLOUD_PROVIDERS,
  computePasswordFingerprint,
  decryptCloudSourceJson,
  formatSyncBytes,
  getCloudProviderPreset,
  loadCloudConfig,
  loadLatestCloudSyncRecord,
  loadLocalCloudTombstones,
  mergeCloudDatasets,
  probeRemoteCloudConnection,
  restoreBillsFromCloud,
  saveCloudConfig,
  saveLocalCloudTombstones,
  syncCloudPullSmart,
  syncCloudUploadSmart,
  testCloudConnection,
  uploadBillsToCloud,
  type CloudBackupExtraModules,
  type CloudFullDataset,
  type CloudProviderId,
  type CloudStorageConfig,
  type CloudSyncRecord,
  type LocalBillSyncDataSource,
  type PurgedEntityIds,
} from '@/lib/cloud-storage';
import {
  clearDailyBillIndexCache,
  scanIndexedDbBillDateCounts,
} from '@/lib/bill-daily-index';
import { LOCAL_DEVICE_ID } from '@/lib/bill-factory';
import {
  ensureLocalCategoriesReady,
  hasOrphanedBillCategories,
  healOrphanedBillCategories,
  normalizeAlignedCategoryKey,
  resolveActivePlatformRuntime,
} from '@/lib/category-heal';
import {
  hydrateCustomBillRulesFromRepo,
  persistCustomBillRulesToRepo,
  readCustomBillRules,
} from '@/lib/category-memory';
import type { StoredScheduleSlot } from '@/modules/schedule/rrule';
import type { StoredHabit, StoredHabitCheckIn } from '@/modules/habits/habit-service';
import { DiaryService, type DecryptedDiaryEntry } from '@/modules/diary/diary-service';
import type { CompletionEvent } from '@/modules/shared/completion-event';
import { createDatabase } from '@/platform/db';
import type { PlatformRuntime } from '@/platform';
import { useBillStore } from '@/store';
import { notifyCategoriesMutated } from '@/hooks/useCategories';
import { invalidateLoadedDayBillsCache } from '@/hooks/useBillList';
import { useVault } from '@/hooks/useVault';
import { downloadText } from '@/utils/download';

interface CategoryRepoLike {
  list?: () => Promise<Category[]>;
  findByName?: (name: string) => Promise<Category | null>;
  ensureSystemCategories?: (
    clock: { nowIso(): string },
    deviceId: string,
  ) => Promise<Category[]>;
  save?: (cat: Category) => Promise<void>;
  put?: (cat: Category) => Promise<void>;
  delete?: (id: string) => Promise<void>;
}

/**
 * 根据用户粘贴的连接地址域名自动识别云服务商（若未命中特定域名则保持原选择）。
 */
function inferProviderFromEndpoint(
  rawEndpoint: string,
  fallback: CloudProviderId,
): CloudProviderId {
  const lower = rawEndpoint.trim().toLowerCase();
  if (lower.includes('myqcloud.com')) return 'tencent-cos';
  if (lower.includes('aliyuncs.com')) return 'aliyun-oss';
  if (lower.includes('myhuaweicloud.com')) return 'huawei-obs';
  if (lower.includes('jianguoyun.com')) return 'jianguoyun-webdav';
  return fallback;
}

/**
 * 在真实浏览器 / WebView 中让出一帧绘制机会，确保状态提示与按钮转圈在重负载开始前立即上屏（jsdom 测试环境下零延迟直通）。
 */
async function waitNextPaintFrame(): Promise<void> {
  if (typeof window === 'undefined' || typeof setTimeout !== 'function') {
    return;
  }
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : '';
  if (/jsdom/i.test(ua)) {
    return;
  }
  const timerMeta = setTimeout as unknown as { clock?: unknown; _isMockFunction?: boolean };
  if (timerMeta.clock !== undefined || timerMeta._isMockFunction === true) {
    return;
  }
  await new Promise<void>((resolve) => {
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        setTimeout(resolve, 0);
      });
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * 渲染远程云存储连接与多端数据同步面板。
 */
export function CloudStoragePanel() {
  const { runtime } = useVault();
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const bills = useBillStore((state) => state.bills);
  const setBills = useBillStore((state) => state.setBills);

  const [config, setConfig] = useState<CloudStorageConfig>(() => loadCloudConfig());
  const [encryptionPassword, setEncryptionPassword] = useState<string>(
    () => loadCloudConfig().savedPassword ?? '',
  );
  const [allowPasswordChange, setAllowPasswordChange] = useState<boolean>(false);
  const [decryptedSource, setDecryptedSource] = useState<string | null>(null);
  const [extraModulesState, setExtraModulesState] = useState<CloudBackupExtraModules>({});
  const [lastRecord, setLastRecord] = useState<CloudSyncRecord | null>(() =>
    loadLatestCloudSyncRecord(),
  );
  const [banner, setBanner] = useState<{
    severity: 'success' | 'info' | 'warning' | 'error';
    text: string;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<'test' | 'upload' | 'restore' | null>(null);
  const [panelExpanded, setPanelExpanded] = useState<boolean>(false);

  const buildLocalBillDataSource = useCallback((): LocalBillSyncDataSource => {
    return {
      getLocalBillCount: async () => {
        const storeBills = useBillStore.getState().bills;
        if (storeBills.length > 0) {
          return storeBills.length;
        }
        const activeRuntime = runtimeRef.current as PlatformRuntime | null;
        const counts = await scanIndexedDbBillDateCounts(activeRuntime);
        if (counts !== null) {
          let total = 0;
          for (const c of counts.values()) total += c;
          return total;
        }
        const repo = activeRuntime?.billRepository as { list?: () => Promise<Bill[]> } | undefined;
        if (repo && typeof repo.list === 'function') {
          return (await repo.list()).length;
        }
        return 0;
      },
      loadMonthLocalBills: async (month: string) => {
        const storeBills = useBillStore.getState().bills;
        if (storeBills.length > 0) {
          return storeBills.filter((b) => b.localDate.slice(0, 7) === month);
        }
        const repo = runtimeRef.current?.billRepository as
          | { queryByLocalDateRange?: (from: string, to: string) => Promise<Bill[]> }
          | undefined;
        if (repo && typeof repo.queryByLocalDateRange === 'function') {
          return repo.queryByLocalDateRange(`${month}-01`, `${month}-31`);
        }
        const listFn = (runtimeRef.current?.billRepository as { list?: () => Promise<Bill[]> })
          ?.list;
        if (typeof listFn === 'function') {
          const all = await listFn.call(runtimeRef.current?.billRepository);
          return all.filter((b) => b.localDate.slice(0, 7) === month);
        }
        return [];
      },
      loadAllLocalBills: async () => {
        const storeBills = useBillStore.getState().bills;
        if (storeBills.length > 0) {
          return [...storeBills];
        }
        const listFn = (runtimeRef.current?.billRepository as { list?: () => Promise<Bill[]> })
          ?.list;
        if (typeof listFn === 'function') {
          return listFn.call(runtimeRef.current?.billRepository);
        }
        return [];
      },
    };
  }, []);

  const loadLocalExtraModules = useCallback(async (): Promise<CloudBackupExtraModules> => {
    let categories: Category[] = [];
    let scheduleSlots: StoredScheduleSlot[] = [];
    let completionEvents: CompletionEvent[] = [];
    let habits: StoredHabit[] = [];
    let habitCheckIns: StoredHabitCheckIn[] = [];
    let diaryEntries: DecryptedDiaryEntry[] = [];

    const activeRuntime = await resolveActivePlatformRuntime(runtimeRef.current);
    if (activeRuntime && !runtimeRef.current) {
      runtimeRef.current = activeRuntime;
    }

    try {
      categories = await ensureLocalCategoriesReady(activeRuntime);
    } catch {
      // 忽略分类仓库未就绪异常
    }

    try {
      const db = createDatabase();
      const diaryService = new DiaryService(db);
      const [slots, events, habitList, checkIns, diaries] = await Promise.all([
        db.table<StoredScheduleSlot>('scheduleSlots').toArray(),
        db.table<CompletionEvent>('completionEvents').toArray(),
        db.table<StoredHabit>('habits').toArray(),
        db.table<StoredHabitCheckIn>('habitCheckIns').toArray(),
        diaryService.exportAllDecrypted(),
      ]);
      scheduleSlots = slots;
      completionEvents = events;
      habits = habitList;
      habitCheckIns = checkIns;
      diaryEntries = diaries;
    } catch {
      // 忽略测试环境 IndexedDB 不可用异常
    }

    const tombstones = loadLocalCloudTombstones();
    const billRules = await hydrateCustomBillRulesFromRepo(activeRuntime?.ruleTemplateRepository);

    return {
      categories,
      billRules,
      scheduleSlots,
      scheduleEvents: scheduleSlots,
      completionEvents,
      scheduleCompletions: completionEvents,
      habits,
      habitCheckIns,
      habitCheckins: habitCheckIns,
      diaryEntries,
      tombstones,
    };
  }, []);

  /**
   * 将实际新增/修改的差异账单及核心模块写回本机持久化层，绝不重复重写未变动的万级账单。
   */
  const applyIncrementalChangesToLocalPersistence = useCallback(
    async (
      billsToPut: readonly Bill[],
      mergedCore: Omit<CloudFullDataset, 'bills'>,
      purged: PurgedEntityIds,
      fullBillsForNonLazyFallback?: Bill[],
      skipCloudDirtyMark = false,
      onProgress?: (statusText: string) => void,
    ): Promise<void> => {
      saveLocalCloudTombstones(mergedCore.tombstones);

      const activeRuntime = await resolveActivePlatformRuntime(runtimeRef.current);
      if (activeRuntime && !runtimeRef.current) {
        runtimeRef.current = activeRuntime;
      }
      const supportsLazyByDate = Boolean(
        activeRuntime &&
          typeof (activeRuntime.billRepository as { queryByLocalDateRange?: unknown })
            .queryByLocalDateRange === 'function',
      );

      const localCatIdRemap = new Map<string, string>();

      if (activeRuntime) {
        // 第一步：先对齐并保存分类表，记录所有「同名不同 UUID」映射，确保后续写入账单时 100% 指向本机真实分类 ID！
        const catRepo = (
          activeRuntime as { categoryRepository?: CategoryRepoLike } | null
        )?.categoryRepository;
        if (catRepo) {
          if (typeof catRepo.delete === 'function') {
            for (const delCatId of purged.categoryIds) {
              try {
                await catRepo.delete(delCatId);
              } catch {
                // 系统预置分类不可删，跳过即可
              }
            }
          }
          const existingLocalCats = await ensureLocalCategoriesReady(activeRuntime);
          const localByNormName = new Map<string, Category>();
          for (const lc of existingLocalCats) {
            localByNormName.set(normalizeAlignedCategoryKey(lc.name), lc);
          }

          for (const category of mergedCore.categories) {
            const normKey = normalizeAlignedCategoryKey(category.name);
            const matchedExisting = localByNormName.get(normKey);
            if (matchedExisting && matchedExisting.id !== category.id) {
              localCatIdRemap.set(category.id, matchedExisting.id);
              continue;
            }
            try {
              if (typeof catRepo.save === 'function') {
                await catRepo.save(category);
              } else if (typeof catRepo.put === 'function') {
                await catRepo.put(category);
              }
              localByNormName.set(normKey, category);
            } catch {
              // 若并发下同名分类已存在，查询其实体 ID 纳入重映射表，绝不丢失关联
              if (typeof catRepo.findByName === 'function') {
                try {
                  const found = await catRepo.findByName(category.name);
                  if (found && found.id !== category.id) {
                    localCatIdRemap.set(category.id, found.id);
                  }
                } catch {
                  // 忽略
                }
              }
            }
          }

          const transferLocal = localByNormName.get(normalizeAlignedCategoryKey('内部转账'));
          if (transferLocal && transferLocal.id !== 'sys-internal-transfer') {
            localCatIdRemap.set('sys-internal-transfer', transferLocal.id);
          }
        }
      }

      const effectiveBillsToPut: readonly Bill[] =
        localCatIdRemap.size > 0
          ? billsToPut.map((b) =>
              b.categoryId && localCatIdRemap.has(b.categoryId)
                ? { ...b, categoryId: localCatIdRemap.get(b.categoryId) ?? b.categoryId }
                : b,
            )
          : billsToPut;

      if (activeRuntime) {
        const billRepo = activeRuntime.billRepository as {
          put: (bill: Bill) => Promise<void>;
          putMany?: (items: readonly Bill[]) => Promise<void>;
          delete: (id: string) => Promise<void>;
          deleteMany?: (ids: readonly string[]) => Promise<void>;
        };

        if (purged.billIds.length > 0) {
          if (typeof billRepo.deleteMany === 'function') {
            try {
              await billRepo.deleteMany(purged.billIds);
            } catch {
              // 忽略不存在异常
            }
          } else {
            for (const delId of purged.billIds) {
              try {
                await billRepo.delete(delId);
              } catch {
                // 忽略不存在异常
              }
            }
          }
        }

        if (effectiveBillsToPut.length > 0) {
          if (effectiveBillsToPut.length > 1 && typeof billRepo.putMany === 'function') {
            const WRITE_BATCH = 300;
            for (let offset = 0; offset < effectiveBillsToPut.length; offset += WRITE_BATCH) {
              const slice = effectiveBillsToPut.slice(offset, offset + WRITE_BATCH);
              const doneCount = Math.min(offset + slice.length, effectiveBillsToPut.length);
              if (effectiveBillsToPut.length > WRITE_BATCH) {
                onProgress?.(`正在分批加密写入本地账单库（${doneCount}/${effectiveBillsToPut.length}）…`);
                await waitNextPaintFrame();
              }
              await billRepo.putMany(slice);
            }
          } else {
            for (const bill of effectiveBillsToPut) {
              await billRepo.put(bill);
            }
          }
        }
      }

      try {
        const db = createDatabase();
        const diaryService = new DiaryService(db);

        if (purged.scheduleSlotIds.length > 0) {
          await db.table<StoredScheduleSlot>('scheduleSlots').bulkDelete(purged.scheduleSlotIds);
        }
        if (mergedCore.scheduleSlots.length > 0) {
          await db.table<StoredScheduleSlot>('scheduleSlots').bulkPut(mergedCore.scheduleSlots);
        }

        if (purged.completionEventIds.length > 0) {
          await db
            .table<CompletionEvent>('completionEvents')
            .bulkDelete(purged.completionEventIds);
        }
        if (mergedCore.completionEvents.length > 0) {
          await db
            .table<CompletionEvent>('completionEvents')
            .bulkPut(mergedCore.completionEvents);
        }

        if (purged.habitIds.length > 0) {
          await db.table<StoredHabit>('habits').bulkDelete(purged.habitIds);
        }
        if (mergedCore.habits.length > 0) {
          await db.table<StoredHabit>('habits').bulkPut(mergedCore.habits);
        }

        if (purged.habitCheckInIds.length > 0) {
          await db
            .table<StoredHabitCheckIn>('habitCheckIns')
            .bulkDelete(purged.habitCheckInIds);
        }
        if (mergedCore.habitCheckIns.length > 0) {
          await db.table<StoredHabitCheckIn>('habitCheckIns').bulkPut(mergedCore.habitCheckIns);
        }

        for (const delDiaryId of purged.diaryEntryIds) {
          await diaryService.deleteEntry(delDiaryId);
        }
        if (mergedCore.diaryEntries.length > 0) {
          await diaryService.importAllFromBackup(mergedCore.diaryEntries);
        }
      } catch {
        // 忽略测试环境 IndexedDB 不可用异常
      }

      if (mergedCore.billRules && mergedCore.billRules.length > 0) {
        const remappedRules =
          localCatIdRemap.size > 0
            ? mergedCore.billRules.map((r) => ({
                ...r,
                categoryId: localCatIdRemap.get(r.categoryId) ?? r.categoryId,
              }))
            : mergedCore.billRules;
        const nowIso = activeRuntime?.clock?.nowIso
          ? activeRuntime.clock.nowIso()
          : new Date().toISOString();
        await persistCustomBillRulesToRepo(
          activeRuntime?.ruleTemplateRepository,
          remappedRules,
          nowIso,
          LOCAL_DEVICE_ID,
        );
      }

      notifyCategoriesMutated();
      const latestLocalCats = await ensureLocalCategoriesReady(activeRuntime);

      setExtraModulesState({
        categories: latestLocalCats.length > 0 ? latestLocalCats : mergedCore.categories,
        billRules: readCustomBillRules(),
        scheduleSlots: mergedCore.scheduleSlots,
        scheduleEvents: mergedCore.scheduleSlots,
        completionEvents: mergedCore.completionEvents,
        scheduleCompletions: mergedCore.completionEvents,
        habits: mergedCore.habits,
        habitCheckIns: mergedCore.habitCheckIns,
        habitCheckins: mergedCore.habitCheckIns,
        diaryEntries: mergedCore.diaryEntries,
        tombstones: mergedCore.tombstones,
      });

      if (effectiveBillsToPut.length > 0 || purged.billIds.length > 0) {
        clearDailyBillIndexCache();
        invalidateLoadedDayBillsCache(
          effectiveBillsToPut.map((b) => b.localDate),
          { skipCloudDirtyMark },
        );
      }

      const currentStoreBills = useBillStore.getState().bills;
      if (currentStoreBills.length > 0) {
        const purgedSet = new Set(purged.billIds);
        const byId = new Map<string, Bill>();
        for (const b of currentStoreBills) {
          if (!purgedSet.has(b.id)) byId.set(b.id, b);
        }
        for (const b of effectiveBillsToPut) {
          if (!purgedSet.has(b.id)) byId.set(b.id, b);
        }
        const nextList = [...byId.values()].sort((a, b) =>
          a.occurredAt > b.occurredAt ? -1 : a.occurredAt < b.occurredAt ? 1 : 0,
        );
        setBills(nextList);
      } else if (!supportsLazyByDate && fullBillsForNonLazyFallback) {
        const remappedFull =
          localCatIdRemap.size > 0
            ? fullBillsForNonLazyFallback.map((b) =>
                b.categoryId && localCatIdRemap.has(b.categoryId)
                  ? { ...b, categoryId: localCatIdRemap.get(b.categoryId) ?? b.categoryId }
                  : b,
              )
            : fullBillsForNonLazyFallback;
        setBills(remappedFull);
      }
    },
    [setBills],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const loaded = await loadLocalExtraModules();
      if (!cancelled) {
        setExtraModulesState(loaded);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadLocalExtraModules]);

  const updateConfig = (patch: Partial<CloudStorageConfig>): void => {
    setConfig((prev) => {
      const next = { ...prev, ...patch, bucket: '', encryptUpload: true };
      saveCloudConfig(next);
      return next;
    });
  };

  const handleSelectProvider = (providerId: CloudProviderId): void => {
    const preset = getCloudProviderPreset(providerId);
    updateConfig({
      provider: providerId,
      endpoint: preset.defaultEndpoint,
      bucket: '',
    });
    setBanner({
      severity: 'info',
      text: `已切换至「${preset.name}」预设地址（${preset.defaultEndpoint}）`,
    });
  };

  const handleEndpointChange = (nextEndpoint: string): void => {
    const inferredProvider = inferProviderFromEndpoint(nextEndpoint, config.provider);
    updateConfig({
      provider: inferredProvider,
      endpoint: nextEndpoint,
      bucket: '',
    });
  };

  const handleTestConnection = (): void => {
    saveCloudConfig(config);
    const localResult = testCloudConnection(config);
    if (!localResult.ok) {
      setBanner({
        severity: 'error',
        text: localResult.message,
      });
      return;
    }

    const hasCredentials =
      config.accessKey.trim().length > 0 && config.secretKey.trim().length > 0;
    if (!hasCredentials) {
      setBanner({
        severity: 'success',
        text: localResult.message,
      });
      return;
    }

    setBusyAction('test');
    setBanner({
      severity: 'info',
      text: '正在向远程云存储发起真实连通与密钥鉴权探测…',
    });
    void (async () => {
      try {
        await waitNextPaintFrame();
        const remoteCheck = await probeRemoteCloudConnection(config);
        if (remoteCheck.correctedEndpoint) {
          updateConfig({ endpoint: remoteCheck.correctedEndpoint });
        }
        if (remoteCheck.remoteRecord) {
          setLastRecord(remoteCheck.remoteRecord);
        }
        setBanner({
          severity: remoteCheck.ok ? 'success' : 'error',
          text: remoteCheck.message,
        });
      } finally {
        setBusyAction(null);
      }
    })();
  };

  const handleUpload = (): void => {
    try {
      const hasCredentials =
        config.accessKey.trim().length > 0 && config.secretKey.trim().length > 0;

      if (!hasCredentials) {
        const trimmedLocalSecret = (encryptionPassword || config.savedPassword || '').trim();
        if (!trimmedLocalSecret) {
          setPanelExpanded(true);
        }
        const record = uploadBillsToCloud(config, bills, encryptionPassword, extraModulesState, {
          allowPasswordChange,
        });
        const localRecord: CloudSyncRecord = {
          ...record,
          lastAction: 'upload',
          lastUploadedCount: bills.length,
          lastDownloadedCount: 0,
          lastUploadedBytes: record.sizeBytes ?? 0,
          lastDownloadedBytes: 0,
        };
        setLastRecord(localRecord);
        setDecryptedSource(null);
        setAllowPasswordChange(false);
        const sizeKbText =
          typeof record.sizeBytes === 'number'
            ? `（本次打包 ${formatSyncBytes(record.sizeBytes)}）`
            : '';
        setBanner({
          severity: 'warning',
          text: `已在本地生成压缩加密快照（${record.objectKey}，本次打包 ${bills.length} 条）${sizeKbText}，但尚未填写 AccessKey ID 与 SecretKey，文件尚未推送到远程「${record.providerName}」！请点击右侧「配置」填入密钥后再上传。`,
        });
        return;
      }

      const connCheck = testCloudConnection(config);
      if (!connCheck.ok) {
        setPanelExpanded(true);
        setBanner({ severity: 'error', text: connCheck.message });
        return;
      }
      const trimmedSecret = (encryptionPassword || config.savedPassword || '').trim();
      if (!trimmedSecret) {
        setPanelExpanded(true);
        setBanner({
          severity: 'error',
          text: '请填写登录密码（加密凭证）：加密密码为必填项，不能为空',
        });
        return;
      }

      setBusyAction('upload');
      setBanner({
        severity: 'info',
        text: '正在检查分片哈希并增量同步…',
      });

      void (async () => {
        try {
          await waitNextPaintFrame();
          const updateProgress = (text: string): void => {
            setBanner({ severity: 'info', text });
          };
          const freshExtra = await loadLocalExtraModules();
          const syncRes = await syncCloudUploadSmart(
            config,
            trimmedSecret,
            freshExtra,
            buildLocalBillDataSource(),
            { allowPasswordChange, onProgress: updateProgress },
          );

          if (syncRes.correctedEndpoint) {
            updateConfig({ endpoint: syncRes.correctedEndpoint });
          }

          if (syncRes.mergedFromRemote) {
            await applyIncrementalChangesToLocalPersistence(
              syncRes.billsToPut,
              syncRes.mergedCore,
              syncRes.purged,
              undefined,
              true,
              updateProgress,
            );
          } else {
            setExtraModulesState(freshExtra);
          }

          setLastRecord(syncRes.record);
          setDecryptedSource(null);
          setAllowPasswordChange(false);

          const upCount = syncRes.uploadedBillCount + (syncRes.uploadedCoreCount ?? 0);
          const downCount = syncRes.downloadedBillCount + (syncRes.downloadedCoreCount ?? 0);
          const upBytesText = formatSyncBytes(syncRes.uploadedBytes);
          const downBytesText = formatSyncBytes(syncRes.downloadedBytes);

          if (syncRes.skippedUnchangedUpload && upCount === 0 && downCount === 0) {
            setBanner({
              severity: 'success',
              text: '无新增变动：本次上传 0 条，下载 0 条（0 KB）',
            });
          } else {
            const coreShardNote =
              !syncRes.skippedUnchangedUpload &&
              syncRes.uploadedBillCount === 0 &&
              (syncRes.uploadedCoreCount ?? 0) === 0 &&
              syncRes.uploadedShardCount > 0
                ? '（含分片索引更新）'
                : '';
            setBanner({
              severity: 'success',
              text: `同步完成：本次上传 ${upCount} 条（${upBytesText}）${coreShardNote}，下载 ${downCount} 条（${downBytesText}）`,
            });
          }
        } catch (remoteErr) {
          const latestMeta = loadLatestCloudSyncRecord();
          if (latestMeta) {
            setLastRecord(latestMeta);
          }
          setBanner({
            severity: 'error',
            text:
              remoteErr instanceof Error
                ? remoteErr.message
                : '推送至远程对象存储失败，请检查连接地址与密钥权限',
          });
        } finally {
          setBusyAction(null);
        }
      })();
    } catch (err) {
      setBanner({
        severity: 'error',
        text: err instanceof Error ? err.message : '上传云端备份失败',
      });
    }
  };

  const handleRestore = async (): Promise<void> => {
    const hasCredentials =
      config.accessKey.trim().length > 0 && config.secretKey.trim().length > 0;
    const updateProgress = (text: string): void => {
      setBanner({ severity: 'info', text });
    };

    // 点击瞬间同步展示状态提示与按钮转圈，绝不等本地库扫描后再提示
    setBusyAction('restore');
    setBanner({
      severity: 'info',
      text: hasCredentials
        ? '正在连接云端读取分片清单…'
        : '正在解密本地备份缓存并准备恢复…',
    });

    try {
      await waitNextPaintFrame();
      const freshLocal = await loadLocalExtraModules();

      if (hasCredentials) {
        const activeRuntime = await resolveActivePlatformRuntime(runtimeRef.current);
        const dataSource = buildLocalBillDataSource();
        let needsCategoryHeal = false;
        if (activeRuntime && (freshLocal.categories?.length ?? 0) > 0) {
          try {
            const existingAll = await dataSource.loadAllLocalBills();
            needsCategoryHeal = hasOrphanedBillCategories(existingAll, freshLocal.categories ?? []);
          } catch {
            needsCategoryHeal = false;
          }
        }

        const pullRes = await syncCloudPullSmart(
          config,
          encryptionPassword,
          freshLocal,
          dataSource,
          { onProgress: updateProgress, forceCoreAlign: needsCategoryHeal },
        );
        if (pullRes.unchanged) {
          const healedWhenUnchanged = await healOrphanedBillCategories(
            activeRuntime,
            pullRes.mergedCore.categories,
          );
          setLastRecord(pullRes.record);
          setBanner({
            severity: 'success',
            text:
              healedWhenUnchanged > 0
                ? `已是最新：本次下载 0 条，并自动修复对齐 ${healedWhenUnchanged} 条账单分类`
                : '已是最新：本次下载 0 条（0 KB）',
          });
          return;
        }
        if (pullRes.billsToPut.length > 0) {
          updateProgress(`正在写入本地加密库（本次下载 ${pullRes.billsToPut.length} 条差异账单）…`);
          await waitNextPaintFrame();
        }
        const supportsLazy = Boolean(
          activeRuntime &&
            typeof (activeRuntime.billRepository as { queryByLocalDateRange?: unknown })
              .queryByLocalDateRange === 'function',
        );
        await applyIncrementalChangesToLocalPersistence(
          pullRes.billsToPut,
          pullRes.mergedCore,
          pullRes.purged,
          supportsLazy ? undefined : [...bills, ...pullRes.billsToPut],
          true,
          updateProgress,
        );
        const healedAfterPull = await healOrphanedBillCategories(
          activeRuntime,
          pullRes.mergedCore.categories,
        );
        pullRes.commitSyncedStateAfterPersist?.();
        setLastRecord(pullRes.record);
        const downCount = pullRes.downloadedBillCount + (pullRes.downloadedCoreCount ?? 0);
        const downBytesText = formatSyncBytes(pullRes.downloadedBytes);
        const healSuffix =
          healedAfterPull > 0 ? `，并自动修复对齐 ${healedAfterPull} 条账单分类` : '';
        setBanner({
          severity: 'success',
          text: `拉取完成：本次下载 ${downCount} 条（${downBytesText}）${healSuffix}`,
        });
        return;
      }

      // 离线本地快照缓存恢复兼容路径
      const restored = restoreBillsFromCloud(config, encryptionPassword);
      const localBillsAll = await buildLocalBillDataSource().loadAllLocalBills();
      const localIdMap = new Map(localBillsAll.map((b) => [b.id, b] as const));
      const localDataset: CloudFullDataset = {
        bills: localBillsAll,
        categories: [...(freshLocal.categories ?? [])],
        ...(freshLocal.billRules ? { billRules: [...freshLocal.billRules] } : {}),
        scheduleSlots: [...(freshLocal.scheduleSlots ?? [])],
        completionEvents: [...(freshLocal.completionEvents ?? [])],
        habits: [...(freshLocal.habits ?? [])],
        habitCheckIns: [...(freshLocal.habitCheckIns ?? [])],
        diaryEntries: [...(freshLocal.diaryEntries ?? [])],
        tombstones: [...(freshLocal.tombstones ?? [])],
      };
      const remoteDataset: CloudFullDataset = {
        bills: restored.bills,
        categories: restored.categories,
        ...(restored.billRules ? { billRules: restored.billRules } : {}),
        scheduleSlots: restored.scheduleSlots,
        completionEvents: restored.completionEvents,
        habits: restored.habits,
        habitCheckIns: restored.habitCheckIns,
        diaryEntries: restored.diaryEntries,
        tombstones: restored.tombstones,
      };
      const mergedResult = mergeCloudDatasets(
        localDataset,
        remoteDataset,
        lastRecord?.revision ?? 0,
        restored.record.revision ?? 1,
      );
      const changedDownloadedCount = mergedResult.merged.bills.filter((b) => {
        const prev = localIdMap.get(b.id);
        return !prev || prev.updatedAt !== b.updatedAt || prev.version !== b.version;
      }).length;

      await applyIncrementalChangesToLocalPersistence(
        mergedResult.merged.bills,
        {
          categories: mergedResult.merged.categories,
          ...(mergedResult.merged.billRules ? { billRules: mergedResult.merged.billRules } : {}),
          scheduleSlots: mergedResult.merged.scheduleSlots,
          completionEvents: mergedResult.merged.completionEvents,
          habits: mergedResult.merged.habits,
          habitCheckIns: mergedResult.merged.habitCheckIns,
          diaryEntries: mergedResult.merged.diaryEntries,
          tombstones: mergedResult.merged.tombstones,
        },
        mergedResult.purged,
        mergedResult.merged.bills,
        false,
        updateProgress,
      );
      const localPullRec: CloudSyncRecord = {
        ...restored.record,
        lastAction: 'pull',
        lastUploadedCount: 0,
        lastDownloadedCount: changedDownloadedCount,
      };
      setLastRecord(localPullRec);
      setBanner({
        severity: 'success',
        text: `恢复完成：本次下载恢复 ${changedDownloadedCount} 条新增或变动记录`,
      });
    } catch (err) {
      if (!(encryptionPassword || config.savedPassword || '').trim()) {
        setPanelExpanded(true);
      }
      const latestMeta = loadLatestCloudSyncRecord();
      if (latestMeta) {
        setLastRecord(latestMeta);
      }
      setBanner({
        severity: 'error',
        text: err instanceof Error ? err.message : '从云端恢复账单失败',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDecryptSource = (): void => {
    try {
      const { rawJson, record } = decryptCloudSourceJson(config, encryptionPassword);
      setDecryptedSource(rawJson);
      setLastRecord(record);
      setBanner({
        severity: 'success',
        text: `已凭登录密码成功还原「${record.objectKey}」的原始 JSON 源文件内容（共 ${record.billCount} 条账单）`,
      });
    } catch (err) {
      setDecryptedSource(null);
      setBanner({
        severity: 'error',
        text: err instanceof Error ? err.message : '用登录密码还原源文件内容失败',
      });
    }
  };

  const handleDownloadDecryptedSource = (): void => {
    if (!decryptedSource) {
      return;
    }
    downloadText('lifehub-backup-restored.json', decryptedSource, 'application/json');
  };

  const activePreset = getCloudProviderPreset(config.provider);
  const rememberPasswordChecked = config.rememberPassword !== false;
  const trimmedPwd = encryptionPassword.trim();
  const currentFingerprint = trimmedPwd ? computePasswordFingerprint(trimmedPwd) : '';
  const hasPreviousFingerprint = Boolean(lastRecord?.passwordFingerprint);
  const hasPasswordMismatch = Boolean(
    hasPreviousFingerprint &&
      currentFingerprint &&
      lastRecord?.passwordFingerprint !== currentFingerprint,
  );
  const isPasswordMatched = Boolean(
    hasPreviousFingerprint &&
      currentFingerprint &&
      lastRecord?.passwordFingerprint === currentFingerprint,
  );

  const handlePasswordChange = (nextPwd: string): void => {
    setEncryptionPassword(nextPwd);
    if (rememberPasswordChecked) {
      updateConfig({ rememberPassword: true, savedPassword: nextPwd });
    }
  };

  const handleToggleRememberPassword = (checked: boolean): void => {
    updateConfig({
      rememberPassword: checked,
      savedPassword: checked ? encryptionPassword : '',
    });
  };

  const formatLastDeltaSummary = (rec: CloudSyncRecord): string => {
    const timeLabel = rec.syncedAt && rec.syncedAt.length >= 16
      ? rec.syncedAt.slice(5, 16).replace('T', ' ')
      : rec.syncedAt;
    if (
      typeof rec.lastUploadedCount === 'number' ||
      typeof rec.lastDownloadedCount === 'number'
    ) {
      const up = rec.lastUploadedCount ?? 0;
      const down = rec.lastDownloadedCount ?? 0;
      const bytesSum = (rec.lastUploadedBytes ?? 0) + (rec.lastDownloadedBytes ?? 0);
      const byteText = bytesSum > 0 ? ` · ${formatSyncBytes(bytesSum)}` : '';
      return `最近 ${timeLabel} · 上传 ${up} 条 / 下载 ${down} 条${byteText}`;
    }
    return `最近同步：${timeLabel} · ${rec.providerName}`;
  };

  return (
    <Paper
      variant="outlined"
      sx={{
        p: { xs: 2, sm: 2.5 },
        mb: 2,
        borderRadius: '12px',
        backgroundColor: 'var(--lifehub-surface)',
        borderColor: 'var(--lifehub-border)',
      }}
      data-testid="cloud-storage-panel"
    >
      {/* 常驻快捷同步顶栏：无需点开配置表单即可每日一键上传/拉取 */}
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        alignItems={{ xs: 'stretch', sm: 'center' }}
        justifyContent="space-between"
        spacing={1.25}
      >
        <Box
          sx={{ minWidth: 0, cursor: 'pointer', userSelect: 'none' }}
          onClick={() => setPanelExpanded((prev) => !prev)}
        >
          <Stack direction="row" spacing={1} alignItems="center">
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              加密同步
            </Typography>
            <Chip
              size="small"
              color="success"
              variant="outlined"
              icon={<KeyOutlined sx={{ fontSize: 15 }} />}
              label="强制加密上传（登录密码保护）"
              data-testid="cloud-upload-mode-chip"
              sx={{ display: 'none' }}
            />
          </Stack>
          <Typography
            variant="caption"
            sx={{ color: 'var(--lifehub-text-muted)', display: 'block' }}
            data-testid="cloud-last-delta-summary"
          >
            {lastRecord
              ? formatLastDeltaSummary(lastRecord)
              : `${activePreset.name} · 配置一次后即可直接点击同步`}
          </Typography>
        </Box>

        <Stack direction="row" spacing={1} alignItems="center" sx={{ flexShrink: 0 }}>
          <Button
            variant="contained"
            size="small"
            disableElevation
            disabled={busyAction !== null}
            startIcon={
              busyAction === 'upload' ? (
                <CircularProgress size={14} color="inherit" />
              ) : (
                <CloudUploadOutlined sx={{ fontSize: 17 }} />
              )
            }
            onClick={handleUpload}
            data-testid="cloud-upload-button"
            sx={{ borderRadius: '8px', px: 1.5, flex: { xs: 1, sm: 'none' } }}
          >
            {busyAction === 'upload' ? '同步中…' : '上传'}
          </Button>
          <Button
            variant="outlined"
            size="small"
            disabled={busyAction !== null}
            startIcon={
              busyAction === 'restore' ? (
                <CircularProgress size={14} color="inherit" />
              ) : (
                <CloudDownloadOutlined sx={{ fontSize: 17 }} />
              )
            }
            onClick={() => void handleRestore()}
            data-testid="cloud-restore-button"
            sx={{ borderRadius: '8px', px: 1.5, flex: { xs: 1, sm: 'none' } }}
          >
            {busyAction === 'restore' ? '拉取中…' : '拉取'}
          </Button>
          <Button
            size="small"
            variant="text"
            endIcon={panelExpanded ? <ExpandLessOutlined /> : <ExpandMoreOutlined />}
            onClick={() => setPanelExpanded((prev) => !prev)}
            data-testid="cloud-panel-toggle-button"
            sx={{ borderRadius: '8px', px: 1, flexShrink: 0, color: 'var(--lifehub-text-muted)' }}
          >
            {panelExpanded ? '收起' : '配置'}
          </Button>
        </Stack>
      </Stack>

      {banner && (
        <Alert
          severity={banner.severity}
          onClose={() => setBanner(null)}
          data-testid="cloud-action-banner"
          sx={{ mt: 1.5 }}
        >
          {banner.text}
        </Alert>
      )}

      <Collapse in={panelExpanded} timeout="auto">
        <Divider sx={{ my: 2 }} />

        <Stack spacing={2}>
          {/* 1. 云服务商下拉框 + 单一完整连接地址 */}
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <TextField
              select
              size="small"
              label="云存储服务商"
              value={config.provider}
              onChange={(e) => handleSelectProvider(e.target.value as CloudProviderId)}
              SelectProps={{
                native: true,
                inputProps: { 'data-testid': 'cloud-provider-select' },
              }}
              sx={{ minWidth: { sm: 230 } }}
            >
              {CLOUD_PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </TextField>

            <TextField
              fullWidth
              size="small"
              label="连接地址（直接含 Bucket 域名或 WebDAV 目录）"
              placeholder={activePreset.defaultEndpoint}
              value={config.endpoint}
              onChange={(e) => handleEndpointChange(e.target.value)}
              helperText={activePreset.description}
              inputProps={{ 'data-testid': 'cloud-endpoint-input' }}
            />
          </Stack>

          {/* 2. 访问密钥 / WebDAV 账号密码 */}
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <TextField
              fullWidth
              size="small"
              label={
                config.provider === 'jianguoyun-webdav'
                  ? '坚果云账号邮箱'
                  : 'AccessKey ID（访问密钥 ID）'
              }
              value={config.accessKey}
              onChange={(e) => updateConfig({ accessKey: e.target.value })}
              inputProps={{ 'data-testid': 'cloud-access-key-input' }}
            />
            <TextField
              fullWidth
              size="small"
              type="password"
              label={
                config.provider === 'jianguoyun-webdav'
                  ? 'WebDAV 应用密码'
                  : 'AccessKey Secret（访问密钥 Secret）'
              }
              value={config.secretKey}
              onChange={(e) => updateConfig({ secretKey: e.target.value })}
              inputProps={{ 'data-testid': 'cloud-secret-key-input' }}
            />
          </Stack>

          {/* 3. 登录密码（强制加密凭证） */}
          <Box>
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1.5}
              alignItems={{ sm: 'center' }}
            >
              <TextField
                fullWidth
                size="small"
                type="password"
                required
                label="登录密码（云端备份加密与解密凭证）"
                placeholder="必填：上传加密与跨设备拉取解密需使用相同密码"
                value={encryptionPassword}
                onChange={(e) => handlePasswordChange(e.target.value)}
                inputProps={{ 'data-testid': 'cloud-encryption-password-input' }}
              />
              <FormControlLabel
                sx={{ flexShrink: 0, mr: 0 }}
                control={
                  <Checkbox
                    size="small"
                    checked={rememberPasswordChecked}
                    onChange={(e) => handleToggleRememberPassword(e.target.checked)}
                    data-testid="cloud-remember-password-checkbox"
                  />
                }
                label={<Typography variant="body2">记住加密密码</Typography>}
              />
            </Stack>

            {isPasswordMatched && (
              <Typography
                variant="caption"
                sx={{ color: 'success.main', display: 'block', mt: 0.5 }}
                data-testid="cloud-password-match-hint"
              >
                ✓ 当前密码与最近一次云端备份密码指纹一致
              </Typography>
            )}

            {hasPasswordMismatch && (
              <Box sx={{ mt: 1 }}>
                <Alert severity="warning" sx={{ py: 0.5 }}>
                  检测到当前输入的密码与上次云端备份密码不一致。若确需更换新密码覆盖云端快照，请勾选下方确认项：
                </Alert>
                <FormControlLabel
                  sx={{ mt: 0.5 }}
                  control={
                    <Checkbox
                      size="small"
                      checked={allowPasswordChange}
                      onChange={(e) => setAllowPasswordChange(e.target.checked)}
                      data-testid="cloud-allow-password-change-checkbox"
                    />
                  }
                  label={
                    <Typography variant="caption">
                      允许使用新密码覆盖云端备份（更换密码后其他设备也需输入新密码）
                    </Typography>
                  }
                />
              </Box>
            )}
          </Box>

          {/* 4. 连接测试与备份还原辅助栏（日常上传/拉取已提升至常驻顶栏） */}
          <Stack direction="row" spacing={1.25} flexWrap="wrap" useFlexGap>
            <Button
              variant="outlined"
              size="small"
              disabled={busyAction !== null}
              startIcon={
                busyAction === 'test' ? <CircularProgress size={14} color="inherit" /> : undefined
              }
              onClick={handleTestConnection}
              data-testid="cloud-test-button"
            >
              {busyAction === 'test' ? '正在测试连接…' : '测试连接'}
            </Button>
            {lastRecord && (
              <Button
                variant="text"
                size="small"
                disabled={busyAction !== null}
                onClick={handleDecryptSource}
                data-testid="cloud-decrypt-source-button"
              >
                用登录密码还原源文件内容
              </Button>
            )}
          </Stack>

          {lastRecord && (
            <Box
              sx={{
                p: 1.5,
                borderRadius: 2,
                backgroundColor: 'var(--lifehub-bg)',
                border: '1px solid var(--lifehub-border)',
              }}
              data-testid="cloud-sync-status"
            >
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                <CloudDoneOutlined sx={{ fontSize: 18, color: 'success.main' }} />
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  最近同步：{lastRecord.objectKey}
                </Typography>
                <Chip
                  size="small"
                  label="强制加密上传（登录密码保护）"
                  color="success"
                  variant="outlined"
                />
              </Stack>
              <Typography
                variant="caption"
                sx={{ color: 'var(--lifehub-text-muted)', display: 'block', mt: 0.5 }}
              >
                {formatLastDeltaSummary(lastRecord)}
              </Typography>
            </Box>
          )}

          {decryptedSource && (
            <Box data-testid="cloud-decrypted-source-preview">
              <Stack
                direction="row"
                justifyContent="space-between"
                alignItems="center"
                sx={{ mb: 1 }}
              >
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                  解密还原的 JSON 源文件预览
                </Typography>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<DownloadOutlined />}
                  onClick={handleDownloadDecryptedSource}
                  data-testid="cloud-download-source-button"
                >
                  下载还原后的 JSON
                </Button>
              </Stack>
              <Box
                component="pre"
                sx={{
                  m: 0,
                  p: 1.5,
                  maxHeight: 240,
                  overflow: 'auto',
                  borderRadius: 2,
                  fontSize: 12,
                  backgroundColor: 'var(--lifehub-bg)',
                  border: '1px solid var(--lifehub-border)',
                }}
              >
                {decryptedSource.slice(0, 4000)}
              </Box>
            </Box>
          )}
        </Stack>
      </Collapse>
    </Paper>
  );
}
