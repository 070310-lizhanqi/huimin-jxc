/**
 * 进销存统计 / 库存预估 / 客户供应商对账单
 *
 * 进销存统计（period 内四类单据的数量与金额）：
 *   采购入库、采购退货、销售出库、销售退货、其它入库、其它出库、调拨
 * 库存预估：按当前库存 × 历史采购均价（估算） + 最近 N 天日均出库 → 可售天数
 * 对账单：往来单位在一段时间内的应收/应付发生额与结余（期初 + 期间发生 - 期间收付 = 期末）
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Request, Response, Router } from 'express';
import { validBizDate } from './db';
import { sendError } from './infra/errors';
import { shouldHideCost } from './middleware/rbac';
import { allocateDocDiscounts, lineAmount, roundQty, type DiscountableLine } from './shared/money';

function rangeOf(req: Request): { from: string; to: string; error: string | null } {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const from = String(req.query.from ?? `${d.getFullYear()}-${p(d.getMonth() + 1)}-01`);
  const to = String(req.query.to ?? `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
  // 日期参数校验：脏日期（格式错/不存在的日历日）会让字符串比较静默输出错账报表
  // （如 '2026-01-01' < '2026/1/1' 恒真 → 期初吞下全部历史），必须拒绝而不是猜
  for (const [label, v] of [
    ['from', from],
    ['to', to],
  ] as const) {
    const err = validBizDate(v);
    if (err) return { from, to, error: `${label} 参数非法：${err}` };
  }
  if (from > to) return { from, to, error: 'from 不能晚于 to' };
  return { from, to, error: null };
}

export function mountJxcReports(router: Router, db: DatabaseSync): void {
  /**
   * 进销存统计：按商品或按单据类型汇总期间内的入/出数量与金额。
   * 返回 rows（按商品归组）与 byType（按单据类型归组）
   */
  router.get('/report/jxc-stat', (req: Request, res: Response) => {
    const teamId = Number(req.query.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0) {
      sendError(req, res, 400, 'teamId 不能为空', 'VALIDATION_ERROR');
      return;
    }
    const range = rangeOf(req);
    if (range.error) {
      sendError(req, res, 400, range.error, 'VALIDATION_ERROR');
      return;
    }
    const { from, to } = range;

    // 按单据类型汇总
    const byType = db
      .prepare(
        `SELECT d.type, COUNT(*) AS count,
                COALESCE(SUM(d.totalQty), 0) AS qty,
                COALESCE(SUM(d.totalAmount), 0) AS amount
         FROM doc d
         WHERE d.teamId = ? AND d.status = 'audit'
           AND d.type IN ('stockin','pin','stockout','sret','otherin','otherout','transfer','adjust','stocktake','assembly','stockinit')
           AND d.date >= ? AND d.date <= ?
         GROUP BY d.type ORDER BY d.type`,
      )
      .all(teamId, from, to) as Array<{ type: string; count: number; qty: number; amount: number }>;

    // 按商品汇总（入 = stockin/otherin/sret/stockinit，出 = stockout/otherout/pin）
    // 结存数量取 stock 表当前实存（不分期间），避免「只看出库看不出库前库存」导致负数。
    // 金额口径（B-数7）：明细毛额先按 (单据, 商品) 聚合、带上整单折扣走 allocateDocDiscounts
    // （与 /report/product、工作台毛利同口径，尾差归该单金额最大的行），再按商品汇总净额；
    // 否则有折扣的销售单会出现 rows 金额（毛额）> byType 金额（totalAmount，已扣折扣），两处对不上。
    const lines = db
      .prepare(
        `SELECT i.docId, i.productId, d.type, d.discount,
                p.name AS prodName, p.spec, p.unit,
                SUM(i.qty) AS qty, SUM(i.amount) AS amount
         FROM doc_item i
         JOIN doc d ON d.id = i.docId
         JOIN product p ON p.id = i.productId
         WHERE d.teamId = ? AND d.status = 'audit' AND d.date >= ? AND d.date <= ?
           AND d.type IN ('stockin','otherin','sret','stockinit','stockout','otherout','pin')
         GROUP BY i.docId, i.productId`,
      )
      .all(teamId, from, to) as Array<{
      docId: number;
      productId: number;
      type: string;
      discount: number | null;
      prodName: string;
      spec: string | null;
      unit: string | null;
      qty: number;
      amount: number;
    }>;
    const netLineAmount = allocateDocDiscounts(lines as DiscountableLine[]);
    const stockMap = new Map<number, number>(
      (
        db
          .prepare(`SELECT productId, COALESCE(SUM(qty), 0) AS stockQty FROM stock WHERE teamId = ? GROUP BY productId`)
          .all(teamId) as Array<{ productId: number; stockQty: number }>
      ).map((s) => [s.productId, s.stockQty]),
    );
    const IN_TYPES = new Set(['stockin', 'otherin', 'sret', 'stockinit']);
    const aggMap = new Map<
      number,
      {
        productId: number;
        prodName: string;
        spec: string | null;
        unit: string | null;
        inQty: number;
        inAmount: number;
        outQty: number;
        outAmount: number;
        stockQty: number;
      }
    >();
    for (const l of lines) {
      const a = aggMap.get(l.productId) ?? {
        productId: l.productId,
        prodName: l.prodName,
        spec: l.spec,
        unit: l.unit,
        inQty: 0,
        inAmount: 0,
        outQty: 0,
        outAmount: 0,
        stockQty: stockMap.get(l.productId) ?? 0,
      };
      const net = netLineAmount.get(`${l.docId}:${l.productId}`) ?? l.amount;
      if (IN_TYPES.has(l.type)) {
        a.inQty = roundQty(a.inQty + l.qty);
        a.inAmount += net;
      } else {
        a.outQty = roundQty(a.outQty + l.qty);
        a.outAmount += net;
      }
      aggMap.set(l.productId, a);
    }
    const rows = [...aggMap.values()]
      .filter((r) => r.inQty !== 0 || r.outQty !== 0)
      .sort((a, b) => b.outAmount - a.outAmount || b.inAmount - a.inAmount);

    const totals = rows.reduce(
      (s, r) => ({
        inQty: roundQty(s.inQty + r.inQty),
        inAmount: s.inAmount + r.inAmount,
        outQty: roundQty(s.outQty + r.outQty),
        outAmount: s.outAmount + r.outAmount,
      }),
      { inQty: 0, inAmount: 0, outQty: 0, outAmount: 0 },
    );

    res.json({
      from,
      to,
      byType,
      rows,
      totals,
      // 口径说明（B-数7，选了“返回里注明口径”而非“补齐类型”）：
      // rows（按商品）仅含进销类单据（stockin/otherin/sret/stockinit/stockout/otherout/pin），
      // byType（按类型）另含 transfer/adjust/stocktake/assembly，两者合计口径不同，不可直接勾稽；
      // rows 的金额已按 allocateDocDiscounts 分摊整单折扣，与 byType 的 totalAmount（已扣折扣）同口径。
      scopeNote:
        '口径说明：rows（按商品）仅含进销类单据（stockin/otherin/sret/stockinit/stockout/otherout/pin），byType（按类型）另含 transfer/adjust/stocktake/assembly，两者合计口径不同，不可直接勾稽；rows 的出库/入库金额已按 allocateDocDiscounts 分摊整单折扣，与 byType 的 totalAmount（已扣折扣）同口径。',
    });
  });

  /**
   * 库存预估：当前库存 + 历史采购均价（估算） + 最近 N 天日均出库 → 可售天数 / 建议补货量
   * days: 统计窗口，默认 30 天
   */
  router.get('/report/stock-forecast', (req: Request, res: Response) => {
    const teamId = Number(req.query.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0) {
      sendError(req, res, 400, 'teamId 不能为空', 'VALIDATION_ERROR');
      return;
    }
    // days 参数守护：Number('abc')=NaN 会让 Math.max(1,NaN)=NaN → startD 变 Invalid Date，
    // 拼出 'NaN-NaN-NaN' 参与日期比较导致接口静默返回空集。
    const rawDays = Number(req.query.days ?? 30);
    const windowDays = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.floor(rawDays))) : 30;
    const d = new Date();
    const end = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const startD = new Date(d.getTime() - windowDays * 86_400_000);
    const start = `${startD.getFullYear()}-${String(startD.getMonth() + 1).padStart(2, '0')}-${String(startD.getDate()).padStart(2, '0')}`;

    // 当前库存
    const stocks = db
      .prepare(
        `SELECT s.productId, COALESCE(SUM(s.qty), 0) AS qty
         FROM stock s WHERE s.teamId = ? GROUP BY s.productId`,
      )
      .all(teamId) as Array<{ productId: number; qty: number }>;
    const stockMap = new Map<number, number>(stocks.map((s) => [s.productId, s.qty]));

    // 窗口内出库数量
    const outs = db
      .prepare(
        `SELECT i.productId, COALESCE(SUM(i.qty), 0) AS qty
         FROM doc_item i JOIN doc d ON d.id = i.docId
         WHERE d.teamId = ? AND d.status = 'audit' AND d.type IN ('stockout','otherout')
           AND d.date >= ? AND d.date <= ?
         GROUP BY i.productId`,
      )
      .all(teamId, start, end) as Array<{ productId: number; qty: number }>;
    const outMap = new Map<number, number>(outs.map((o) => [o.productId, o.qty]));

    // 成本（与 aging.ts / report.ts 同口径：历史采购均价（估算），零价入库不计入分母，
    // 全零价商品 avgCost 为 NULL、调用方回落到 purchasePrice；加 d.date <= 今天 上限，
    // 未来业务日期的补录入库不参与当前成本估算）
    const hideCost = shouldHideCost(db, req);
    const end2 = end;
    const costMap = hideCost
      ? new Map<number, number>()
      : new Map<number, number>(
          (
            db
              .prepare(
                `SELECT l.productId,
                        SUM(CASE WHEN l.unitCost > 0 THEN l.qty * l.unitCost ELSE 0 END) * 1.0
                          / NULLIF(SUM(CASE WHEN l.unitCost > 0 THEN l.qty ELSE 0 END), 0) AS avgCost
                 FROM stock_ledger l JOIN doc d ON d.id = l.refDocId
                 WHERE l.teamId = ? AND l.direction = 'in' AND d.type = 'stockin' AND d.status = 'audit'
                   AND d.date <= ?
                 GROUP BY l.productId`,
              )
              .all(teamId, end2) as Array<{ productId: number; avgCost: number }>
          ).map((c) => [c.productId, c.avgCost]),
        );

    const products = db
      .prepare('SELECT id, name, spec, unit, purchasePrice, lowQty FROM product WHERE teamId = ?')
      .all(teamId) as Array<{
      id: number;
      name: string;
      spec: string | null;
      unit: string | null;
      purchasePrice: number;
      lowQty: number;
    }>;

    const rows = products.map((p) => {
      const qty = stockMap.get(p.id) ?? 0;
      const outQty = outMap.get(p.id) ?? 0;
      const avgDailyOut = outQty / windowDays;
      const unitCost = hideCost ? null : Math.round(costMap.get(p.id) ?? p.purchasePrice);
      const amount = unitCost === null ? null : lineAmount(qty, unitCost);
      // 可售天数：无出库记录时视为无限
      const saleableDays = avgDailyOut > 0 ? Math.floor(qty / avgDailyOut) : null;
      // 建议补货：可售天数 < 15 天时补到 30 天用量
      const targetQty = avgDailyOut * 30;
      const suggestQty = saleableDays !== null && saleableDays < 15 ? Math.max(0, Math.ceil(targetQty - qty)) : 0;
      return {
        productId: p.id,
        prodName: p.name,
        spec: p.spec,
        unit: p.unit,
        qty,
        outQty,
        avgDailyOut: Math.round(avgDailyOut * 100) / 100,
        unitCost,
        amount,
        saleableDays,
        suggestQty,
        lowQty: p.lowQty ?? 0,
      };
    });
    rows.sort((a, b) => {
      // 可售天数升序（null 视为无限，排最后），再按库存金额/库存数量降序
      const da = a.saleableDays === null ? Number.MAX_SAFE_INTEGER : a.saleableDays;
      const db2 = b.saleableDays === null ? Number.MAX_SAFE_INTEGER : b.saleableDays;
      if (da !== db2) return da - db2;
      if (a.amount !== null && b.amount !== null) return b.amount - a.amount;
      return b.qty - a.qty;
    });

    res.json({ from: start, to: end, windowDays, rows });
  });

  /**
   * 往来对账单：某往来单位在期间内的明细流水 + 期初/期末结余。
   * mode=ar 客户（应收），mode=ap 供应商（应付）。
   * 明细包含：单据（发生额）与收付款单（冲减额），按日期升序。
   */
  router.get('/report/statement', (req: Request, res: Response) => {
    const teamId = Number(req.query.teamId);
    const partnerId = Number(req.query.partnerId);
    const mode = String(req.query.mode ?? 'ar') === 'ap' ? 'ap' : 'ar';
    if (!Number.isInteger(teamId) || teamId <= 0) {
      sendError(req, res, 400, 'teamId 不能为空', 'VALIDATION_ERROR');
      return;
    }
    if (!Number.isInteger(partnerId) || partnerId <= 0) {
      sendError(req, res, 400, 'partnerId 不能为空', 'VALIDATION_ERROR');
      return;
    }
    const range = rangeOf(req);
    if (range.error) {
      sendError(req, res, 400, range.error, 'VALIDATION_ERROR');
      return;
    }
    const { from, to } = range;
    const partnerType = mode === 'ar' ? 'cus' : 'ven';
    const chargeTypes = mode === 'ar' ? "('stockout','sret')" : "('stockin','pin')";
    const settleType = mode === 'ar' ? 'receipt' : 'payment';
    const reverseType = mode === 'ar' ? 'payment' : 'receipt';
    const signOf = (type: string) => {
      if (mode === 'ar') return type === 'sret' ? -1 : 1;
      return type === 'pin' ? -1 : 1;
    };

    // 期初 = 期间之前的单据发生额（退货取负） - 期间之前的收付
    // （settlement 必须带 partnerType：customer/vendor 自增 id 可能撞号，避免串账）
    const beforeRows = db
      .prepare(
        `SELECT type, COALESCE(SUM(totalAmount), 0) AS amt FROM doc
         WHERE teamId = ? AND status = 'audit' AND type IN ${chargeTypes}
           AND partnerType = ? AND partnerId = ? AND date < ?
         GROUP BY type`,
      )
      .all(teamId, partnerType, partnerId, from) as Array<{ type: string; amt: number }>;
    const beforeDocs = beforeRows.reduce((s, r) => s + r.amt * signOf(r.type), 0);
    // 期初结算净额：正向收款冲减，反向类型（AR 的 payment=现退客户 / AP 的 receipt=供应商退款）
    // 是退货单审核时落账、bump 往来为正——期初不把它加回去就与 partner_balance 对不上。
    // 注意占位符顺序：CASE 的 ? 在 SELECT 列表里排第一
    const beforeSettle = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN type = ? THEN amount ELSE -amount END), 0) AS amt FROM settlement
         WHERE teamId = ? AND type IN (?, ?) AND partnerType = ? AND partnerId = ? AND date < ?`,
      )
      .get(settleType, teamId, settleType, reverseType, partnerType, partnerId, from) as { amt: number };
    const opening = beforeDocs - beforeSettle.amt;

    // 期间明细
    const chargeRows = db
      .prepare(
        `SELECT id, billNo, date, type, totalAmount, remark FROM doc
         WHERE teamId = ? AND status = 'audit' AND type IN ${chargeTypes}
           AND partnerType = ? AND partnerId = ? AND date >= ? AND date <= ?
         ORDER BY date ASC, id ASC`,
      )
      .all(teamId, partnerType, partnerId, from, to) as Array<{
      id: number;
      billNo: string;
      date: string;
      type: string;
      totalAmount: number;
      remark: string | null;
    }>;
    const settleRows = db
      .prepare(
        `SELECT id, date, amount, type, accountId, remark FROM settlement
         WHERE teamId = ? AND type IN (?, ?) AND partnerType = ? AND partnerId = ? AND date >= ? AND date <= ?
         ORDER BY date ASC, id ASC`,
      )
      .all(teamId, settleType, reverseType, partnerType, partnerId, from, to) as Array<{
      id: number;
      date: string;
      amount: number;
      type: string;
      accountId: number | null;
      remark: string | null;
    }>;

    interface Line {
      date: string;
      kind: 'doc' | 'settle';
      billNo: string;
      label: string;
      debit: number;
      credit: number;
      balance: number;
      remark: string | null;
    }
    const DOC_LABEL: Record<string, string> = {
      stockin: '采购入库',
      pin: '采购退货',
      stockout: '销售出库',
      sret: '销售退货',
    };
    const lines: Line[] = [];
    // 期初订金抵扣：期间之前的订金冲减往来但不生成 settlement，从期初中扣除
    const beforeDep = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN type = 'sret' THEN -deposit WHEN type = 'pin' THEN -deposit ELSE deposit END), 0) AS amt
         FROM doc
         WHERE teamId = ? AND status = 'audit' AND type IN ${chargeTypes}
           AND partnerType = ? AND partnerId = ? AND deposit > 0 AND date < ?`,
      )
      .get(teamId, partnerType, partnerId, from) as { amt: number };
    const openingFinal = opening - beforeDep.amt;
    let balance = openingFinal;
    // 同日排序：单据行 → 收付款行 → 订金抵扣行。
    // ord 是类别权重而非 id 偏移——原先用 1_000_000+id / 2_000_000+id 区分，
    // doc 自增 id 超过百万后单据行会被排到收付款行之后，同日内错序
    const merged: Array<{ date: string; ord: number; seq: number; line: Omit<Line, 'balance'> }> = [];
    for (const r of chargeRows) {
      merged.push({
        date: r.date,
        ord: 0,
        seq: r.id,
        line: {
          date: r.date,
          kind: 'doc',
          billNo: r.billNo,
          label: DOC_LABEL[r.type] ?? r.type,
          debit: r.totalAmount * signOf(r.type) > 0 ? r.totalAmount * signOf(r.type) : 0,
          credit: r.totalAmount * signOf(r.type) < 0 ? -r.totalAmount * signOf(r.type) : 0,
          remark: r.remark,
        },
      });
    }
    for (const r of settleRows) {
      const isReverse = r.type !== settleType;
      merged.push({
        date: r.date,
        ord: 1,
        seq: r.id,
        line: {
          date: r.date,
          kind: 'settle',
          // 收付款记录无单号体系，用 收-/付- 前缀代替裸 #id（打印件可读）
          billNo: `${settleType === 'receipt' ? '收' : '付'}-${r.id}`,
          label: isReverse ? '退款' : settleType === 'receipt' ? '收款' : '付款',
          // 退款（退货单当场退款，审核时 bump 往来为正）在应收/应付上都是「加回」，渲染为借方
          debit: isReverse ? r.amount : 0,
          credit: isReverse ? 0 : r.amount,
          remark: r.remark,
        },
      });
    }
    // 订金抵扣：审核时已冲减往来但不生成 settlement，需要在对账单里补一行，
    // 否则期末余额会把订金抵掉的部分仍计为未结（与账龄口径一致）。
    const depRows = db
      .prepare(
        `SELECT id, date, billNo, deposit, type FROM doc
         WHERE teamId = ? AND status = 'audit' AND type IN ${chargeTypes}
           AND partnerType = ? AND partnerId = ? AND deposit > 0 AND date >= ? AND date <= ?
         ORDER BY date ASC, id ASC`,
      )
      .all(teamId, partnerType, partnerId, from, to) as Array<{
      id: number;
      date: string;
      billNo: string;
      deposit: number;
      type: string;
    }>;
    for (const r of depRows) {
      const dep = signOf(r.type) > 0 ? r.deposit : -r.deposit;
      if (dep === 0) continue;
      merged.push({
        date: r.date,
        ord: 2,
        seq: r.id,
        line: {
          date: r.date,
          kind: 'settle',
          billNo: r.billNo,
          label: '订金抵扣',
          // 退货单（sret/pin）的订金抵扣方向为负：审核时 bump 往来为正（应收/应付加回），是借方行
          debit: dep < 0 ? -dep : 0,
          credit: dep > 0 ? dep : 0,
          remark: '开单审核时订金自动冲减往来',
        },
      });
    }
    merged.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.ord - b.ord || a.seq - b.seq));
    for (const m of merged) {
      balance += m.line.debit - m.line.credit;
      lines.push({ ...m.line, balance });
    }

    const periodDebit = lines.reduce((s, l) => s + l.debit, 0);
    const periodCredit = lines.reduce((s, l) => s + l.credit, 0);

    // 往来单位名称
    const table = partnerType === 'cus' ? 'customer' : 'vendor';
    const partner = db
      .prepare(`SELECT id, name, mobile, address FROM ${table} WHERE id = ? AND teamId = ?`)
      .get(partnerId, teamId) as
      { id: number; name: string; mobile: string | null; address: string | null } | undefined;

    res.json({
      mode,
      from,
      to,
      partner: partner ?? { id: partnerId, name: `#${partnerId}`, mobile: null, address: null },
      opening: openingFinal,
      periodDebit,
      periodCredit,
      closing: openingFinal + periodDebit - periodCredit,
      lines,
    });
  });
}
