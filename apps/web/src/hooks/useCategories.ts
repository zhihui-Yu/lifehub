/**
 * 分类 Hook。
 *
 * 架构位置：apps/web 的「Hooks」层。
 *
 * 说明：封装分类的**列表 + 增删改**。写操作后调用 `reload()` 重新拉取，保证内存态一致。
 * 系统预置分类不可删除（`CategoryRepository.delete` 会抛错），这里原样向上抛，由调用方提示。
 */
import { useCallback, useEffect, useState } from 'react';
import type { Category } from '@lifehub/core';
import { useVault } from './useVault';
import {
  buildCategory,
  CATEGORY_LOCAL_DEVICE_ID,
  type CategoryInput,
} from '@/lib/category-factory';
import { recordCloudTombstone } from '@/lib/cloud-tombstones';
import { syncAutoSnapshotToStorageDir } from '@/utils/download';

/** 分类 Hook 的返回值。 */
export interface UseCategoriesResult {
  /** 分类列表。 */
  categories: Category[];
  /** 是否正在加载。 */
  loading: boolean;
  /** 中文错误提示。 */
  error: string | null;
  /** 重新加载。 */
  reload: () => Promise<void>;
  /** 新增分类。 */
  addCategory: (input: CategoryInput) => Promise<Category>;
  /** 更新分类。 */
  updateCategory: (existing: Category, input: CategoryInput) => Promise<void>;
  /** 删除分类（系统预置会抛错）。 */
  deleteCategory: (id: string) => Promise<void>;
}

/** 模块级分类内存缓存（首屏零闪烁直出，且仅在分类内容实际变化时触发落盘快照，消除切 Tab 重复写盘）。 */
let cachedCategoryRuntime: unknown = null;
let cachedCategories: Category[] = [];
let lastPersistedSignature = '';

/** 读取当前内存已缓存的分类列表快照（无额外 I/O）。 */
export function getCachedCategoriesSnapshot(): readonly Category[] {
  return cachedCategories;
}

/** 在云端同步拉取或分类自愈落库后，清空旧分类内存缓存并广播通知所有挂载中的分类 Hook 立即刷新。 */
export function notifyCategoriesMutated(): void {
  cachedCategories = [];
  lastPersistedSignature = '';
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('lifehub:categories-mutated'));
  }
}

/**
 * 初始化分类列表与写操作。
 *
 * @returns 分类 Hook 的返回值
 */
export function useCategories(): UseCategoriesResult {
  const { runtime, status } = useVault();
  const [categories, setCategories] = useState<Category[]>(() =>
    runtime && cachedCategoryRuntime === runtime ? cachedCategories : [],
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    async (forcePersist = false) => {
      if (!runtime || status !== 'unlocked') {
        return;
      }
      setLoading(true);
      try {
        const list =
          typeof runtime.categoryRepository.ensureSystemCategories === 'function' && runtime.clock
            ? await runtime.categoryRepository.ensureSystemCategories(
                runtime.clock,
                CATEGORY_LOCAL_DEVICE_ID,
              )
            : await runtime.categoryRepository.list();
        cachedCategoryRuntime = runtime;
        cachedCategories = list;
        setCategories(list);
        setError(null);
        const signature = list.map((c) => `${c.id}:${c.name}:${c.version}`).join('|');
        if (forcePersist || signature !== lastPersistedSignature) {
          lastPersistedSignature = signature;
          syncAutoSnapshotToStorageDir(
            JSON.stringify(
              {
                schema: 'lifehub-categories-v1',
                updatedAt: new Date().toISOString(),
                categoryCount: list.length,
                categories: list,
              },
              null,
              2,
            ),
            'lifehub-categories.json',
          );
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '本地数据读写失败');
      } finally {
        setLoading(false);
      }
    },
    [runtime, status],
  );

  useEffect(() => {
    void reload(false);
  }, [reload]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    const handleCategoriesMutated = () => {
      void reload(false);
    };
    window.addEventListener('lifehub:categories-mutated', handleCategoriesMutated);
    return () => {
      window.removeEventListener('lifehub:categories-mutated', handleCategoriesMutated);
    };
  }, [reload]);

  const addCategory = useCallback(
    async (input: CategoryInput): Promise<Category> => {
      if (!runtime) {
        throw new Error('保险库未就绪');
      }
      const category = buildCategory(input, {
        clock: runtime.clock,
        deviceId: CATEGORY_LOCAL_DEVICE_ID,
      });
      await runtime.categoryRepository.save(category);
      await reload(true);
      return category;
    },
    [runtime, reload],
  );

  const updateCategory = useCallback(
    async (existing: Category, input: CategoryInput): Promise<void> => {
      if (!runtime) {
        throw new Error('保险库未就绪');
      }
      const category = buildCategory(input, { clock: runtime.clock, deviceId: CATEGORY_LOCAL_DEVICE_ID }, existing);
      await runtime.categoryRepository.save(category);
      await reload(true);
    },
    [runtime, reload],
  );

  const deleteCategory = useCallback(
    async (id: string): Promise<void> => {
      if (!runtime) {
        throw new Error('保险库未就绪');
      }
      await runtime.categoryRepository.delete(id);
      recordCloudTombstone('category', id);
      await reload(true);
    },
    [runtime, reload],
  );

  return { categories, loading, error, reload: () => reload(true), addCategory, updateCategory, deleteCategory };
}
