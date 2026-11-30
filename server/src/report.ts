/**
 * 报表：销售统计（按日汇总）/ 商品销售排行（含成本毛利估算）/ 客户销售排行
 * 口径：仅统计已审核（status='audit'）单据；作废单不计入。
 * 日期为 'YYYY-MM-DD' 字符串比较，默认范围本月 1 号至今。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Request, Response, Router } from 'express';
import { validBizDate } from './db';
import { sendError } from './infra/errors';
import { parseOptionalPositiveInt } from './infra/validate';
import { shouldHideCost } from './middleware/rbac';
import { allocateDocDiscounts, roundHalfAwayFromZero, roundQty, type DiscountableLine } from './shared/money';

export { allocateDocDiscounts, roundHalfAwayFromZero, type DiscountableLine };

type Value = string | number | null;

interface SalesDay {
  day: string;
  saleAmount: number;
  retAmount: number;
  saleQty: number;
  retQty: number;
  orderCount: number;
}

interface ProductReportRow {
  productId: number;
  prodName: string;
  unit: string | null;
  spec: string | null;
  purchasePrice: number | null;
  saleQty: number;
  retQty: number;
  saleAmount: number;
  retAmount: number;
  avgCost: number | null;
  netQty: number;
  netAmount: number;
  estCost: number | null;
  estProfit: number | null;
}

interface CustomerReportRow {
  cusId: number | null;
  cusName: string | null;
  saleAmount: number;
  retAmount: number;
  orderCount: number;
}

/** 报表日期参数校验：脏日期（'2026/10/1'）会让字符串比较整体失效，报表静默漏计。
 *  合法值直接返回；非法值回落默认区间（本月）。
 *  升级：原来只验格式（'2026-02-30' 这类不存在的日历日能通过），现复用 validBizDate 做真实日历校验。 */
function rangeOf(req: Request): { from: string; to: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return {
    from: String(req.query.from ?? `${y}-${m}-01`),
    to: String(req.query.to ?? `${y}-${m}-${String(now.getDate()).padStart(2, '0')}`),
  };
}

/** 报表日期参数校验：与 jxc-report 的 rangeOf 同口径——脏日期直接 400 拒绝，
 *  不做静默回落（回落会把错账伪装成「本月没数据」，用户无从察觉参数没生效）。 */
function strictRange(req: Request): { from: string; to: string; error: string | null } {
  const { from, to } = rangeOf(req);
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

/** 报表日期参数校验：与 jxc-report 的 rangeOf 同口径——脏日期直接 400 拒绝 */

export function mountReports(router: Router, db: DatabaseSync): void {
  // 按日销售汇总（销售出库 + 销售退货）
  // partnerId 可选过滤：按单个客户看日销售（测试与「看某客户当日成交」场景共用）
  router.get('/report/sales', (req: Request, res: Response) => {
    const teamId = Number(req.query.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0) {
      return sendError(req, res, 400, 'teamId 不能为空', 'VALIDATION_ERROR');
    }
    const range = strictRange(req);
    if (range.error) return sendError(req, res, 400, range.error, 'VALIDATION_ERROR');
    const partnerRes = parseOptionalPositiveInt(req.query.partnerId, 'partnerId');
    if (!partnerRes.ok) return sendError(req, res, 400, partnerRes.error, 'VALIDATION_ERROR');
    const { from, to } = range;
    const conds = [
      'd.teamId = ?',
      "d.status = 'audit'",
      "d.type IN ('stockout', 'sret')",
      'd.date >= ?',
      'd.date <= ?',
    ];
    const args: Value[] = [teamId, from, to];
    if (partnerRes.value !== null) {
      conds.push("d.partnerId = ? AND (d.partnerType = 'cus' OR d.partnerType IS NULL)");
      args.push(partnerRes.value);
    }
    const days = db
      .prepare(
        `SELECT substr(d.date, 1, 10) AS day,
                SUM(CASE WHEN d.type = 'stockout' THEN d.totalAmount ELSE 0 END) AS saleAmount,
                SUM(CASE WHEN d.type = 'sret' THEN d.totalAmount ELSE 0 END) AS retAmount,
                SUM(CASE WHEN d.type = 'stockout' THEN d.totalQty ELSE 0 END) AS saleQty,
                SUM(CASE WHEN d.type = 'sret' THEN d.totalQty ELSE 0 END) AS retQty,
                COUNT(CASE WHEN d.type = 'stockout' THEN 1 END) AS orderCount
         FROM doc d
         WHERE ${conds.join(' AND ')}
         GROUP BY day ORDER BY day`,
      )
      .all(...args) as unknown as SalesDay[];
    const totals = days.reduce(
      (s, r) => ({
        saleAmount: s.saleAmount + r.saleAmount,
        retAmount: s.retAmount + r.retAmount,
        saleQty: roundQty(s.saleQty + r.saleQty),
        retQty: roundQty(s.retQty + r.retQty),
        orderCount: s.orderCount + r.orderCount,
      }),
      { saleAmount: 0, retAmount: 0, saleQty: 0, retQty: 0, orderCount: 0 },
    );
    return res.json({ from, to, days, totals });
  });

  // 商品销售排行（含历史采购均价（估算）与毛利估算）
  // 口径说明：销售额按「明细行金额 - 分摊整单折扣」计，与按日/客户报表的 d.totalAmount（已扣折扣）一致；
  // 折扣按行金额占比分摊，单内尾差归该单金额最大的行，保证 Σ行分摊 = 整单折扣。
  router.get('/report/product', (req: Request, res: Response) => {
    const teamId = Number(req.query.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0) {
      return sendError(req, res, 400, 'teamId 不能为空', 'VALIDATION_ERROR');
    }
    const range = strictRange(req);
    if (range.error) return sendError(req, res, 400, range.error, 'VALIDATION_ERROR');
    const { from, to } = range;
    // 按 (单据, 商品) 聚合，带上整单折扣用于分摊（毛额由各分摊行合计得出，无需子查询）
    const lines = db
      .prepare(
        `SELECT i.docId, i.productId, d.type, d.discount,
                p.name AS prodName, p.unit, p.spec, p.purchasePrice,
                SUM(i.qty) AS qty, SUM(i.amount) AS amount
         FROM doc_item i
         JOIN doc d ON d.id = i.docId
         JOIN product p ON p.id = i.productId
         WHERE d.teamId = ? AND d.status = 'audit' AND d.type IN ('stockout', 'sret')
           AND d.date >= ? AND d.date <= ?
         GROUP BY i.docId, i.productId`,
      )
      .all(teamId, from, to) as Array<{
      docId: number;
      productId: number;
      type: string;
      discount: number;
      prodName: string;
      unit: string | null;
      spec: string | null;
      purchasePrice: number;
      qty: number;
      amount: number;
    }>;
    // 单据级折扣分摊：共享 allocateDocDiscounts（与工作台毛利同口径），尾差归最大行
    /** 行实际销售额（扣掉分摊折扣） */
    const netLineAmount = allocateDocDiscounts(lines);
    // 按商品汇总
    const prodMeta = new Map<
      number,
      { prodName: string; unit: string | null; spec: string | null; purchasePrice: number }
    >();
    const aggMap = new Map<number, { saleQty: number; retQty: number; saleAmount: number; retAmount: number }>();
    for (const l of lines) {
      if (!prodMeta.has(l.productId)) {
        prodMeta.set(l.productId, {
          prodName: l.prodName,
          unit: l.unit,
          spec: l.spec,
          purchasePrice: l.purchasePrice,
        });
      }
      const a = aggMap.get(l.productId) ?? { saleQty: 0, retQty: 0, saleAmount: 0, retAmount: 0 };
      const net = netLineAmount.get(`${l.docId}:${l.productId}`) ?? l.amount;
      if (l.type === 'stockout') {
        a.saleQty = roundQty(a.saleQty + l.qty);
        a.saleAmount += net;
      } else {
        a.retQty = roundQty(a.retQty + l.qty);
        a.retAmount += net;
      }
      aggMap.set(l.productId, a);
    }
    const rows = [...aggMap.entries()]
      .map(([pid, a]) => ({ productId: pid, ...prodMeta.get(pid)!, ...a }))
      .sort((x, y) => y.saleAmount - x.saleAmount || y.retAmount - x.retAmount);
    // 历史采购均价（估算）：仅统计已审核采购入库单的入库流水，且限定入库日期 ≤ 报表 to
    // （不加日期上限会把"报表期之后才入库"的采购价算进当期成本，毛利失真；
    //  作废采购入库的反冲流水 direction='out'，天然不影响；退货/盘盈也不计入）
    // 注意：这不是真正的加权平均成本——全历史累计、无零库存重置、期初/其它入库/
    // 盘盈/组装产出不计入（见 C-数1 的 FIFO/移动加权方案）；零价入库（unitCost<=0，
    // 如赠品/价缺省）不计入分母，否则会把均价拖低。改口径后同期报表数字会变
    // （零价入库不再拖低均价，均价与货值/毛利估算随之上升），属修正值。
    // 全零价商品 avgCost 为 NULL，调用方回落到 purchasePrice。
    const hideCost = shouldHideCost(db, req);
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
              .all(teamId, to) as Array<{ productId: number; avgCost: number }>
          ).map((c) => [c.productId, c.avgCost]),
        );
    const out: ProductReportRow[] = rows.map((r) => {
      const netQty = roundQty(r.saleQty - r.retQty);
      const netAmount = r.saleAmount - r.retAmount;
      if (hideCost) {
        return {
          productId: r.productId,
          prodName: r.prodName,
          unit: r.unit,
          spec: r.spec,
          purchasePrice: null,
          saleQty: r.saleQty,
          retQty: r.retQty,
          saleAmount: r.saleAmount,
          retAmount: r.retAmount,
          avgCost: null,
          netQty,
          netAmount,
          estCost: null,
          estProfit: null,
        };
      }
      const avgCost = costMap.get(r.productId) ?? r.purchasePrice;
      const estCost = roundHalfAwayFromZero(netQty * avgCost);
      return {
        productId: r.productId,
        prodName: r.prodName,
        unit: r.unit,
        spec: r.spec,
        purchasePrice: r.purchasePrice,
        saleQty: r.saleQty,
        retQty: r.retQty,
        saleAmount: r.saleAmount,
        retAmount: r.retAmount,
        avgCost: Math.round(avgCost),
        netQty,
        netAmount,
        estCost,
        estProfit: netAmount - estCost,
      };
    });
    return res.json({ from, to, rows: out });
  });

  // 客户销售排行（所有销售向单据按客户归组；未选客户的单据归入「未指定客户」行，
  // 保证客户排行合计 = 净销售额，与按日/商品口径一致）
  router.get('/report/customer', (req: Request, res: Response) => {
    const teamId = Number(req.query.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0) {
      return sendError(req, res, 400, 'teamId 不能为空', 'VALIDATION_ERROR');
    }
    const range = strictRange(req);
    if (range.error) return sendError(req, res, 400, range.error, 'VALIDATION_ERROR');
    const { from, to } = range;
    const rows = db
      .prepare(
        `SELECT d.partnerId AS cusId, c.name AS cusName,
                SUM(CASE WHEN d.type = 'stockout' THEN d.totalAmount ELSE 0 END) AS saleAmount,
                SUM(CASE WHEN d.type = 'sret' THEN d.totalAmount ELSE 0 END) AS retAmount,
                COUNT(CASE WHEN d.type = 'stockout' THEN 1 END) AS orderCount
         FROM doc d LEFT JOIN customer c ON c.id = d.partnerId AND c.teamId = d.teamId AND (d.partnerType = 'cus' OR d.partnerType IS NULL)
         WHERE d.teamId = ? AND d.status = 'audit' AND d.type IN ('stockout', 'sret')
           AND (d.partnerType = 'cus' OR d.partnerType IS NULL)
           AND d.date >= ? AND d.date <= ?
         GROUP BY d.partnerId ORDER BY saleAmount DESC`,
      )
      .all(teamId, from, to) as unknown as CustomerReportRow[];
    return res.json({ from, to, rows });
  });
}
