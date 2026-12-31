/** Where each box goes. Tools are small chips inside the agent that has them. */

import type { ElkExtendedEdge, ElkNode } from "elkjs";
import ElkModule from "elkjs/lib/elk.bundled.js";
import type { OrchMap, Part } from "./types.ts";

export interface Box {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
  /** Holds other boxes and is open. */
  open: boolean;
  /** Parts inside, when it could be opened or closed. */
  holds: number;
  chips: string[];
  columns: number;
}

export interface Wire {
  from: string;
  to: string;
  kinds: string[];
  labels: string[];
  /** Links on the map this line stands for. */
  links: number[];
  points: Array<[number, number]>;
}

export interface Layout {
  width: number;
  height: number;
  boxes: Box[];
  wires: Wire[];
}

const HEAD = 52;
const CHIP_H = 24;
const Elk = ((ElkModule as unknown as { default?: unknown }).default ?? ElkModule) as new () => { layout(g: ElkNode): Promise<ElkNode> };

export async function layoutMap(whole: OrchMap, closed: Set<string> = new Set(), hide: Set<string> = new Set()): Promise<Layout> {
  const map = { ...whole, parts: whole.parts.filter((p) => !hide.has(p.kind)) };
  const byId = new Map(map.parts.map((p) => [p.id, p]));
  const inside = new Map<string | undefined, Part[]>();
  // What sat inside a hidden part moves out to the nearest one shown.
  const all = new Map(whole.parts.map((p) => [p.id, p]));
  const home = (p: Part): string | undefined => {
    let q = p.parent;
    while (q && !byId.has(q)) q = all.get(q)?.parent;
    return q;
  };
  for (const p of map.parts) inside.set(home(p), [...(inside.get(home(p)) ?? []), p]);
  const isChip = (p: Part) => p.kind === "tool" && !inside.has(p.id) && !!home(p) && byId.get(home(p)!)!.kind !== "group";
  const shown = new Map<string, Box>();

  const build = (p: Part, depth: number): ElkNode => {
    const kids = inside.get(p.id) ?? [];
    const boxes = kids.filter((k) => !isChip(k));
    const chips = kids.filter(isChip).map((k) => k.id);
    const open = boxes.length > 0 && !closed.has(p.id);
    const showChips = !closed.has(p.id) || !boxes.length ? chips : [];
    const columns = showChips.length > 12 ? 3 : showChips.length > 3 ? 2 : 1;
    const longest = Math.max(0, ...showChips.map((c) => byId.get(c)!.label.length));
    const w = Math.max(190, Math.min(320, 40 + p.label.length * 8), showChips.length ? columns * (longest * 6.6 + 26) + 20 : 0);
    const chipsH = showChips.length ? Math.ceil(showChips.length / columns) * CHIP_H + 10 : 0;
    shown.set(p.id, { id: p.id, x: 0, y: 0, w, h: HEAD + chipsH, depth, open, holds: boxes.length, chips: showChips, columns });
    if (!open) return { id: p.id, width: w, height: HEAD + chipsH };
    return {
      id: p.id,
      children: boxes.map((k) => build(k, depth + 1)),
      layoutOptions: { "elk.padding": `[top=${HEAD + chipsH + 8},left=18,bottom=18,right=18]`, "elk.nodeSize.constraints": "MINIMUM_SIZE", "elk.nodeSize.minimum": `(${w},${HEAD + chipsH})` },
    };
  };
  const children = (inside.get(undefined) ?? []).map((p) => build(p, 0));

  const visible = (id: string): string | null => {
    for (let p = byId.get(id); p; p = home(p) ? byId.get(home(p)!) : undefined) if (shown.has(p.id)) return p.id;
    return null;
  };
  const wires = new Map<string, Wire>();
  map.links.forEach((l, i) => {
    const from = visible(l.from);
    const to = visible(l.to);
    if (!from || !to || from === to) return;
    const k = `${from}\0${to}`;
    const w = wires.get(k) ?? { from, to, kinds: [], labels: [], links: [], points: [] };
    if (!w.kinds.includes(l.kind)) w.kinds.push(l.kind);
    if (l.label && !w.labels.includes(l.label)) w.labels.push(l.label);
    w.links.push(i);
    wires.set(k, w);
  });
  const list = [...wires.values()];
  const root = await new Elk().layout({
    id: "\0root",
    children,
    edges: list.map((w, i): ElkExtendedEdge => ({ id: `w${i}`, sources: [w.from], targets: [w.to] })),
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.json.shapeCoords": "ROOT",
      "elk.json.edgeCoords": "ROOT",
      "elk.layered.spacing.nodeNodeBetweenLayers": "56",
      "elk.spacing.nodeNode": "22",
      "elk.spacing.edgeNode": "16",
      "elk.spacing.componentComponent": "36",
      "elk.aspectRatio": "1.7",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
    },
  });
  const place = (n: ElkNode) => {
    const b = shown.get(n.id);
    if (b) Object.assign(b, { x: n.x ?? 0, y: n.y ?? 0, w: n.width ?? b.w, h: n.height ?? b.h });
    n.children?.forEach(place);
  };
  place(root);
  for (const e of root.edges ?? []) {
    const s = e.sections?.[0];
    if (s) list[Number(e.id.slice(1))].points = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map((p) => [p.x, p.y]);
  }
  return { width: root.width ?? 0, height: root.height ?? 0, boxes: [...shown.values()], wires: list };
}
