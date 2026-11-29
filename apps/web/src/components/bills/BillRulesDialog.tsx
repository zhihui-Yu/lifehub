/**
 * 自定义账单规则弹窗组件（极简交互 · 同时适配 Windows 桌面端与 Android 手机端）。
 *
 * 架构位置：apps/web 的「账单组件」层。
 *
 * 说明：
 * - 允许用户配置「交易对方包含 / 备注包含 / 对方或备注包含 某字符 → 自动设为内部转账或指定分类」；
 * - 添加规则后立即对本地存量匹配账单生效，并在后续导入（CSV/XLSX/PDF）与手动记账时最高优先级自动归类。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import AddOutlined from '@mui/icons-material/AddOutlined';
import CloseOutlined from '@mui/icons-material/CloseOutlined';
import DeleteOutline from '@mui/icons-material/DeleteOutline';
import {
  isTransferCategory,
  type Category,
  type CategoryRule,
  type CategoryRuleField,
} from '@lifehub/core';
import { CategoryIcon } from '@/components/common/VisualIcons';
import { useVault } from '@/hooks/useVault';
import { LOCAL_DEVICE_ID } from '@/lib/bill-factory';
import { ensureRealTransferCategoryId } from '@/lib/category-heal';
import {
  hydrateCustomBillRulesFromRepo,
  persistCustomBillRulesToRepo,
  readCustomBillRules,
} from '@/lib/category-memory';
import type { PlatformRuntime } from '@/platform';

/** 字段匹配范围标签。 */
const FIELD_SCOPE_LABELS: Record<CategoryRuleField, string> = {
  counterparty: '交易对方包含',
  note: '备注包含',
  any: '对方或备注包含',
};

/** 自定义账单规则弹窗属性。 */
export interface BillRulesDialogProps {
  /** 是否打开弹窗。 */
  open: boolean;
  /** 关闭回调。 */
  onClose: () => void;
  /** 可选目标分类列表（含内部转账）。 */
  categories: readonly Category[];
  /** 新增或更新单条规则后，对存量历史账单立即批量应用的回调（返回受影响账单条数）。 */
  onApplyRuleToExistingBills?: (rule: CategoryRule) => Promise<number>;
}

/**
 * 渲染极简自定义账单规则弹窗。
 */
export function BillRulesDialog({
  open,
  onClose,
  categories,
  onApplyRuleToExistingBills,
}: BillRulesDialogProps) {
  const { runtime } = useVault();

  const sortedCategories = useMemo(() => {
    const list = [...categories];
    list.sort((a, b) => {
      const aTrans = isTransferCategory(a) ? 0 : 1;
      const bTrans = isTransferCategory(b) ? 0 : 1;
      if (aTrans !== bTrans) return aTrans - bTrans;
      return a.sortOrder - b.sortOrder;
    });
    return list;
  }, [categories]);

  const defaultTransferCatId = useMemo(
    () =>
      sortedCategories.find((c) => isTransferCategory(c))?.id ??
      sortedCategories[0]?.id ??
      'sys-internal-transfer',
    [sortedCategories],
  );

  const categoryNameMap = useMemo(() => {
    const map = new Map<string, Category>();
    for (const c of sortedCategories) {
      map.set(c.id, c);
    }
    return map;
  }, [sortedCategories]);

  const [rules, setRules] = useState<CategoryRule[]>(() => readCustomBillRules());
  const [field, setField] = useState<CategoryRuleField>('counterparty');
  const [pattern, setPattern] = useState('');
  const [targetCategoryId, setTargetCategoryId] = useState<string>(defaultTransferCatId);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    severity: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setFeedback(null);
    setTargetCategoryId((prev) =>
      prev && sortedCategories.some((c) => c.id === prev) ? prev : defaultTransferCatId,
    );
    let cancelled = false;
    void hydrateCustomBillRulesFromRepo(runtime?.ruleTemplateRepository).then((loaded) => {
      if (!cancelled) {
        setRules(loaded);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, runtime, defaultTransferCatId, sortedCategories]);

  const handleAddRule = async (): Promise<void> => {
    const trimmed = pattern.trim();
    if (!trimmed) {
      setFeedback({ severity: 'error', text: '请输入需要匹配的字符' });
      return;
    }
    if (!targetCategoryId) {
      setFeedback({ severity: 'error', text: '请选择目标分类' });
      return;
    }

    setBusy(true);
    setFeedback(null);
    try {
      const resolvedCategoryId =
        targetCategoryId === 'sys-internal-transfer'
          ? await ensureRealTransferCategoryId(runtime as PlatformRuntime, sortedCategories)
          : targetCategoryId;
      const normalizedLower = trimmed.toLowerCase();
      const newRule: CategoryRule = {
        id: `rule-${field}-${normalizedLower}`,
        priority: 2000,
        matchType: 'contains',
        field,
        pattern: trimmed,
        categoryId: resolvedCategoryId,
      };
      const nextRules = [
        newRule,
        ...rules.filter(
          (r) =>
            !(
              (r.field ?? 'any') === field &&
              r.pattern.trim().toLowerCase() === normalizedLower
            ),
        ),
      ];
      const nowIso = runtime?.clock?.nowIso ? runtime.clock.nowIso() : new Date().toISOString();
      await persistCustomBillRulesToRepo(
        runtime?.ruleTemplateRepository,
        nextRules,
        nowIso,
        LOCAL_DEVICE_ID,
      );
      setRules(readCustomBillRules());
      setPattern('');

      let updatedCount = 0;
      if (onApplyRuleToExistingBills) {
        updatedCount = await onApplyRuleToExistingBills(newRule);
      }
      const catName = categoryNameMap.get(targetCategoryId)?.name ?? '内部转账';
      setFeedback({
        severity: 'success',
        text:
          updatedCount > 0
            ? `已保存规则，并自动将 ${updatedCount} 条匹配账单归入「${catName}」`
            : `已保存规则，后续导入或记账命中「${trimmed}」将自动归入「${catName}」`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRule = async (ruleId: string): Promise<void> => {
    const nextRules = rules.filter((r) => r.id !== ruleId);
    const nowIso = runtime?.clock?.nowIso ? runtime.clock.nowIso() : new Date().toISOString();
    await persistCustomBillRulesToRepo(
      runtime?.ruleTemplateRepository,
      nextRules,
      nowIso,
      LOCAL_DEVICE_ID,
    );
    setRules(readCustomBillRules());
    setFeedback(null);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="sm"
      fullWidth
      aria-labelledby="bill-rules-dialog-title"
      data-testid="bill-rules-dialog"
    >
      <DialogTitle
        id="bill-rules-dialog-title"
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          pb: 1,
          px: { xs: 2, sm: 3 },
        }}
      >
        <Typography component="span" variant="subtitle1" sx={{ fontWeight: 700 }}>
          账单规则
        </Typography>
        <IconButton size="small" aria-label="关闭账单规则" onClick={onClose}>
          <CloseOutlined fontSize="small" />
        </IconButton>
      </DialogTitle>

      <DialogContent sx={{ px: { xs: 2, sm: 3 }, pb: 2.5 }}>
        {/* 极简添加栏：范围 + 包含字符 + 目标分类 + 添加 */}
        <Stack spacing={1.25}>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
            <Select
              size="small"
              value={field}
              onChange={(e) => setField(e.target.value as CategoryRuleField)}
              inputProps={{
                'aria-label': '匹配字段',
                'data-testid': 'bill-rule-field-select',
              }}
              sx={{ minWidth: { sm: 148 }, borderRadius: '8px' }}
            >
              <MenuItem value="counterparty">交易对方包含</MenuItem>
              <MenuItem value="note">备注包含</MenuItem>
              <MenuItem value="any">对方或备注包含</MenuItem>
            </Select>

            <TextField
              size="small"
              fullWidth
              placeholder="输入字符，如：招商银行 / 姓名"
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAddRule();
                }
              }}
              inputProps={{
                'aria-label': '匹配字符',
                'data-testid': 'bill-rule-pattern-input',
              }}
              sx={{ '& .MuiOutlinedInput-root': { borderRadius: '8px' } }}
            />
          </Stack>

          <Stack direction="row" spacing={1} alignItems="center">
            <Select
              size="small"
              fullWidth
              value={targetCategoryId}
              onChange={(e) => setTargetCategoryId(e.target.value)}
              inputProps={{
                'aria-label': '归入分类',
                'data-testid': 'bill-rule-category-select',
              }}
              sx={{ flex: 1, minWidth: 0, borderRadius: '8px' }}
            >
              {sortedCategories.map((cat) => {
                const isTransfer = isTransferCategory(cat);
                return (
                  <MenuItem key={cat.id} value={cat.id}>
                    {isTransfer ? `${cat.name}（不计收支）` : cat.name}
                  </MenuItem>
                );
              })}
            </Select>

            <Button
              variant="contained"
              size="small"
              disableElevation
              disabled={busy}
              startIcon={<AddOutlined sx={{ fontSize: 17 }} />}
              onClick={() => void handleAddRule()}
              data-testid="add-bill-rule-button"
              sx={{ height: 40, px: 2, borderRadius: '8px', flexShrink: 0, fontWeight: 600 }}
            >
              添加
            </Button>
          </Stack>
        </Stack>

        {feedback ? (
          <Alert
            severity={feedback.severity}
            sx={{ mt: 1.5, py: 0.25 }}
            onClose={() => setFeedback(null)}
            data-testid="bill-rule-feedback"
          >
            {feedback.text}
          </Alert>
        ) : null}

        <Divider sx={{ my: 2 }} />

        {/* 单层规则列表 */}
        {rules.length === 0 ? (
          <Typography
            variant="body2"
            sx={{ color: 'var(--lifehub-text-muted)', py: 1.5, textAlign: 'center' }}
            data-testid="bill-rules-empty"
          >
            暂无自定义规则。添加后自动匹配存量与后续导入账单。
          </Typography>
        ) : (
          <Stack spacing={0} divider={<Divider />} data-testid="bill-rules-list">
            {rules.map((rule) => {
              const cat = categoryNameMap.get(rule.categoryId);
              const catLabel =
                cat?.name ??
                (rule.categoryId === 'sys-internal-transfer' ? '内部转账' : '指定分类');
              const scopeLabel = FIELD_SCOPE_LABELS[rule.field ?? 'any'];
              return (
                <Box
                  key={rule.id}
                  data-testid={`bill-rule-row-${rule.id}`}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 1,
                    py: 1,
                  }}
                >
                  <Box
                    sx={{
                      minWidth: 0,
                      flex: 1,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 0.75,
                      flexWrap: 'wrap',
                      fontSize: 13.5,
                    }}
                  >
                    <Typography
                      component="span"
                      variant="caption"
                      sx={{ color: 'var(--lifehub-text-muted)' }}
                    >
                      {scopeLabel}
                    </Typography>
                    <Typography component="span" variant="body2" sx={{ fontWeight: 700 }}>
                      「{rule.pattern}」
                    </Typography>
                    <Typography
                      component="span"
                      variant="caption"
                      sx={{ color: 'var(--lifehub-text-muted)' }}
                    >
                      →
                    </Typography>
                    <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                      <CategoryIcon icon={cat?.icon} name={catLabel} size={17} />
                      <Typography component="span" variant="body2" sx={{ fontWeight: 600 }}>
                        {catLabel}
                      </Typography>
                    </Box>
                  </Box>

                  <IconButton
                    size="small"
                    aria-label={`删除规则 ${rule.pattern}`}
                    onClick={() => void handleDeleteRule(rule.id)}
                    sx={{ color: 'var(--lifehub-text-muted)', flexShrink: 0 }}
                  >
                    <DeleteOutline fontSize="small" />
                  </IconButton>
                </Box>
              );
            })}
          </Stack>
        )}
      </DialogContent>
    </Dialog>
  );
}
