// agent 地图一层的布局：上面一张卡片是这一层的上级（这一步的 agent，或钻进去的那个节点），
// 下面一排排是它直接启动的子 agent、工作流（按开始时间，放不下就换行）。连线从上级往下走，
// 换行的那几排从左边的竖线分出去，不穿过卡片。纯计算，方便测试。
import { roundedPolyline } from '../../../shared/flow.ts';

export const CARD_W = 224;
export const CARD_H = 60;
export const ROOT_W = 280;
export const ROOT_H = 56;
/** 卡片之间左右的空 */
export const GAP_X = 16;
/** 上级和第一排之间 */
export const GAP_TOP = 44;
/** 排和排之间 */
export const GAP_ROW = 28;
export const PAD = 24;

export interface Box { x: number; y: number; w: number; h: number }
export interface LevelLayout {
  width: number;
  height: number;
  root: Box;
  cards: (Box & { id: string })[];
  /** 每张卡片一条线（SVG path），和 cards 一一对应 */
  links: string[];
}

/** 一排放几张 */
export function columnsFor(width: number): number {
  return Math.max(1, Math.floor((width - 2 * PAD + GAP_X) / (CARD_W + GAP_X)));
}

export function levelLayout(ids: string[], width: number): LevelLayout {
  const W = Math.max(width, Math.max(ROOT_W, CARD_W) + 2 * PAD);
  const cols = columnsFor(W);
  const used = Math.max(1, Math.min(ids.length, cols));
  const gridW = used * CARD_W + (used - 1) * GAP_X;
  const x0 = Math.round((W - gridW) / 2);
  const root: Box = { x: Math.round((W - ROOT_W) / 2), y: PAD, w: ROOT_W, h: ROOT_H };
  const top0 = root.y + root.h + GAP_TOP;
  const rcx = root.x + root.w / 2;
  const bus = root.y + root.h + GAP_TOP / 2;
  // 换行的几排走左边：第一列左边的空里一条竖线
  const spine = x0 - GAP_X / 2 - 4;
  const cards: LevelLayout['cards'] = [];
  const links: string[] = [];
  ids.forEach((id, k) => {
    const row = Math.floor(k / cols);
    const col = k % cols;
    const x = x0 + col * (CARD_W + GAP_X);
    const y = top0 + row * (CARD_H + GAP_ROW);
    cards.push({ id, x, y, w: CARD_W, h: CARD_H });
    const cx = x + CARD_W / 2;
    links.push(row === 0
      ? roundedPolyline([[rcx, root.y + root.h], [rcx, bus], [cx, bus], [cx, y]], 8)
      : roundedPolyline([[rcx, root.y + root.h], [rcx, bus], [spine, bus], [spine, y - GAP_ROW / 2], [cx, y - GAP_ROW / 2], [cx, y]], 8));
  });
  const rows = Math.ceil(ids.length / cols);
  const height = (rows ? top0 + rows * CARD_H + (rows - 1) * GAP_ROW : root.y + root.h) + PAD;
  return { width: W, height, root, cards, links };
}
