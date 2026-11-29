/**
 * 账单编辑对话框（记一笔 / 编辑一笔）。
 *
 * 架构位置：apps/web 的「账单组件」层。
 *
 * 说明：新增与编辑共用同一对话框；`initial` 为 null 时是「记一笔」。
 * 表单只收集**明文输入**，组装成 `ManualBillInput` 后交给 `onSubmit`，
 * 由上层（页面）负责校验与落库，错误信息回显到对话框。
 */
import { useEffect, useState } from 'react';
import {
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import type { Bill, Category, Direction } from '@lifehub/core';
import { isTransferCategory, toLocalDate, toWallClock } from '@lifehub/core';
import { WheelDateField, WheelTimeField } from '@/components/common/WheelPicker';
import type { ManualBillInput } from '@/lib/bill-factory';
import { lookupRememberedCategoryId } from '@/lib/category-memory';
import { useBillStore, useSettingsStore } from '@/store';

/** 账单编辑对话框的属性。 */
export interface BillEditDialogProps {
  /** 是否打开。 */
  open: boolean;
  /** 被编辑的账单；null 表示新增。 */
  initial: Bill | null;
  /** 分类列表（用于分类下拉）。 */
  categories: Category[];
  /** 关闭回调。 */
  onClose: () => void;
  /** 提交回调；返回 true 表示成功（对话框关闭），false / 抛错表示失败（保持打开并提示）。 */
  onSubmit: (input: ManualBillInput, options?: { rememberCategory?: boolean }) => Promise<boolean>;
  /** 可选：编辑存量账单时的删除回调（方便移动端点击账单进入编辑窗后直接删除）。 */
  onDelete?: (bill: Bill) => Promise<void> | void;
  /** 可选：唤起分类管理弹窗的快捷入口回调。 */
  onOpenCategoryManager?: () => void;
  /** 可选：在分类管理弹窗中刚新增的分类 ID，用于在记账弹窗内自动选中。 */
  autoSelectCategoryId?: string | null;
}

/** 方向选项。 */
const DIRECTION_OPTIONS: { value: Direction; label: string }[] = [
  { value: 'expense', label: '支出' },
  { value: 'income', label: '收入' },
  { value: 'refund', label: '退款' },
];

/**
 * 渲染账单编辑对话框。
 *
 * @param props 组件属性
 * @returns React 节点
 */
export function BillEditDialog({
  open,
  initial,
  categories,
  onClose,
  onSubmit,
  onDelete,
  onOpenCategoryManager,
  autoSelectCategoryId,
}: BillEditDialogProps) {
  const timezone = useSettingsStore((state) => state.timezone);
  const allBills = useBillStore((state) => state.bills);
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [amountText, setAmountText] = useState('');
  const [direction, setDirection] = useState<Direction>('expense');
  const [counterparty, setCounterparty] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [note, setNote] = useState('');
  const [rememberCategory, setRememberCategory] = useState(true);
  const [userModifiedCategory, setUserModifiedCategory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  // 打开或切换编辑对象时，按用户在设置中配置的默认时区回填表单字段。
  useEffect(() => {
    if (!open) {
      return;
    }
    const effectiveTimeZone =
      timezone ||
      (typeof Intl !== 'undefined'
        ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
        : 'UTC');
    if (initial) {
      const parsedInstant = new Date(initial.occurredAt);
      const isValidInstant = !Number.isNaN(parsedInstant.getTime());
      let resolvedDate = initial.localDate;
      let resolvedTime = '00:00';
      if (isValidInstant) {
        try {
          if (
            !(
              effectiveTimeZone === 'Asia/Shanghai' &&
              initial.sourceTimeZone === 'Asia/Shanghai' &&
              initial.localDate === initial.occurredAt.slice(0, 10)
            )
          ) {
            resolvedDate = toLocalDate(parsedInstant, effectiveTimeZone);
          }
          resolvedTime = toWallClock(parsedInstant, effectiveTimeZone);
        } catch {
          resolvedDate = initial.localDate;
          resolvedTime = toWallClock(parsedInstant, 'UTC');
        }
      }
      setDate(resolvedDate);
      setTime(resolvedTime);
      setAmountText((initial.amountMinor / 100).toString());
      setDirection(initial.direction);
      setCounterparty(initial.counterparty);
      const rememberedForInitial =
        !initial.categoryId
          ? lookupRememberedCategoryId(
              { counterparty: initial.counterparty, note: initial.note },
              allBills,
            )
          : null;
      setCategoryId(initial.categoryId ?? rememberedForInitial ?? '');
      setNote(initial.note);
    } else {
      const now = new Date();
      let todayInTimezone = now.toISOString().slice(0, 10);
      let currentTimeInTimezone = now.toISOString().slice(11, 16);
      try {
        todayInTimezone = toLocalDate(now, effectiveTimeZone);
        currentTimeInTimezone = toWallClock(now, effectiveTimeZone);
      } catch {
        // 时区标识异常时回退 UTC 日期与时间。
      }
      setDate(todayInTimezone);
      setTime(currentTimeInTimezone);
      setAmountText('');
      setDirection('expense');
      setCounterparty('');
      setCategoryId('');
      setNote('');
    }
    setRememberCategory(true);
    setUserModifiedCategory(false);
    setBusy(false);
    setLocalError(null);
  }, [open, initial, timezone, allBills]);

  // 当「记一笔」或「编辑未分类账单」且用户尚未手动改过分类时，输入已知交易对方/备注自动回填记住的分类。
  useEffect(() => {
    if (!open || userModifiedCategory || (initial && initial.categoryId)) {
      return;
    }
    const matched = lookupRememberedCategoryId({ counterparty, note }, allBills);
    if (matched && categories.some((c) => c.id === matched)) {
      setCategoryId(matched);
    }
  }, [open, counterparty, note, userModifiedCategory, initial, allBills, categories]);

  // 在记账弹窗内顺手新建分类后，自动选中刚新建的分类。
  useEffect(() => {
    if (!open || !autoSelectCategoryId) {
      return;
    }
    if (categories.some((c) => c.id === autoSelectCategoryId)) {
      setUserModifiedCategory(true);
      setCategoryId(autoSelectCategoryId);
    }
  }, [open, autoSelectCategoryId, categories]);

  const handleSubmit = async (): Promise<void> => {
    setBusy(true);
    setLocalError(null);
    try {
      const input: ManualBillInput = {
        date,
        time: time.trim() === '' ? undefined : time.trim(),
        amountText,
        direction,
        counterparty,
        categoryId: categoryId === '' ? null : categoryId,
        note,
      };
      const ok = await onSubmit(input, { rememberCategory });
      if (ok) {
        onClose();
      }
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth aria-labelledby="bill-edit-title">
      <DialogTitle id="bill-edit-title" sx={{ px: { xs: 2, sm: 3 }, pt: 2, pb: 1 }}>
        {initial ? '编辑账单' : '记一笔'}
      </DialogTitle>
      <DialogContent sx={{ px: { xs: 2, sm: 3 }, pt: 1 }}>
        <Stack spacing={1.5} sx={{ mt: 0.5 }}>
          {/* 第一位：金额（元），打开即聚焦，突出核心操作 */}
          <TextField
            fullWidth
            autoFocus
            size="small"
            type="number"
            inputProps={{ min: 0, step: '0.01', 'data-testid': 'bill-edit-amount-input' }}
            label="金额（元）"
            placeholder="0.00"
            value={amountText}
            onChange={(event) => setAmountText(event.target.value)}
          />

          {/* 第二行：方向 + 分类并排，减少纵向滚动 */}
          <Stack direction="row" spacing={1.5}>
            <FormControl fullWidth size="small" sx={{ flex: 1 }}>
              <InputLabel id="bill-direction-label">方向</InputLabel>
              <Select
                labelId="bill-direction-label"
                label="方向"
                value={direction}
                onChange={(event) => setDirection(event.target.value as Direction)}
              >
                {DIRECTION_OPTIONS.map((option) => (
                  <MenuItem key={option.value} value={option.value}>
                    {option.label}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>

            <FormControl fullWidth size="small" sx={{ flex: 1.4 }}>
              <InputLabel id="bill-category-label">分类</InputLabel>
              <Select
                labelId="bill-category-label"
                label="分类"
                value={categoryId}
                onChange={(event) => {
                  setUserModifiedCategory(true);
                  setCategoryId(event.target.value);
                }}
              >
                <MenuItem value="">未分类</MenuItem>
                {categories.map((category) => (
                  <MenuItem key={category.id} value={category.id}>
                    {isTransferCategory(category) ? `${category.name}（不计收支）` : category.name}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
          </Stack>
          {onOpenCategoryManager ? (
            <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: '4px !important' }}>
              <Button
                size="small"
                variant="text"
                onClick={onOpenCategoryManager}
                data-testid="bill-dialog-manage-categories-button"
                sx={{ py: 0, px: 0.75, minHeight: 24, fontSize: '0.76rem' }}
              >
                管理 / + 新建分类
              </Button>
            </Box>
          ) : null}

          {/* 第三行：日期 + 时间并排（点击弹出极简纯滚轮） */}
          <Stack direction="row" spacing={1.5}>
            <WheelDateField
              fullWidth
              label="日期"
              value={date}
              onChange={setDate}
              sx={{ flex: 1.2 }}
            />
            <WheelTimeField
              fullWidth
              label="时间（可选）"
              value={time}
              clearable
              onChange={setTime}
              sx={{ flex: 1 }}
            />
          </Stack>

          {/* 第四行：交易对方与备注（选填） */}
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <TextField
              fullWidth
              size="small"
              label="交易对方"
              placeholder="选填，如：星巴克"
              value={counterparty}
              onChange={(event) => setCounterparty(event.target.value)}
            />
            <TextField
              fullWidth
              size="small"
              label="备注"
              placeholder="选填，如：早餐"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
          </Stack>

          <FormControlLabel
            sx={{ mt: -0.5, mb: -0.5, ml: 0 }}
            control={
              <Checkbox
                size="small"
                checked={rememberCategory}
                onChange={(event) => setRememberCategory(event.target.checked)}
                data-testid="remember-category-checkbox"
              />
            }
            label={
              <Typography variant="caption" sx={{ color: 'var(--lifehub-text-muted)' }}>
                记住相同交易对方/备注的分类选择
              </Typography>
            }
          />
        </Stack>
        {localError ? (
          <Typography variant="body2" color="error" sx={{ mt: 1 }}>
            {localError}
          </Typography>
        ) : null}
      </DialogContent>
      <DialogActions sx={{ justifyContent: initial && onDelete ? 'space-between' : 'flex-end' }}>
        {initial && onDelete ? (
          <Button
            color="error"
            disabled={busy}
            data-testid="bill-edit-delete-button"
            onClick={() => {
              setBusy(true);
              void Promise.resolve(onDelete(initial))
                .then(() => {
                  onClose();
                })
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            删除
          </Button>
        ) : null}
        <Box sx={{ display: 'inline-flex', gap: 1 }}>
          <Button onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="contained" onClick={() => void handleSubmit()} disabled={busy}>
            {initial ? '保存' : '记一笔'}
          </Button>
        </Box>
      </DialogActions>
    </Dialog>
  );
}
