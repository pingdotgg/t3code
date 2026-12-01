import { BoardCardId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type GraphNode, taskGraph } from "./boardTaskGraph.logic";

const id = (name: string) => BoardCardId.make(`card:${name}`);
const task = (name: string, waitsOn: ReadonlyArray<string> = []) => ({
  id: id(name),
  blockedBy: waitsOn.map(id),
});
type Task = ReturnType<typeof task>;

const everything = () => true;
const name = (node: GraphNode<Task>) =>
  (node.kind === "task" ? node.task.id : node.cardId).replace("card:", "");
/** Each row's cards, top to bottom, left to right. */
const rows = (graph: ReturnType<typeof taskGraph<Task>>) => {
  const byTop = new Map<number, Array<string>>();
  for (const node of graph.nodes) {
    const top = node.y + node.height;
    byTop.set(top, [...(byTop.get(top) ?? []), name(node)]);
  }
  return [...byTop.entries()].toSorted(([a], [b]) => a - b).map(([, names]) => names);
};
const links = (graph: ReturnType<typeof taskGraph<Task>>) =>
  graph.edges.map((edge) => `${edge.from.replace("card:", "")}>${edge.to.replace("card:", "")}`);

describe("a requirement's tasks as a graph", () => {
  it("puts tasks that can run together side by side, and the one waiting on both below", () => {
    const graph = taskGraph(
      [
        task("design"),
        task("api", ["design"]),
        task("form", ["design"]),
        task("ship", ["api", "form"]),
      ],
      [],
      everything,
    );
    expect(rows(graph)).toEqual([["design"], ["api", "form"], ["ship"]]);
    expect(links(graph)).toEqual(["design>api", "design>form", "api>ship", "form>ship"]);
    // The two arrows into "ship" meet it apart, each from its own side.
    const into = graph.edges.filter((edge) => edge.to === id("ship"));
    expect(into[0]!.tip.x).toBeLessThan(into[1]!.tip.x);
    expect(into[0]!.tip.y).toBe(into[1]!.tip.y);
  });

  it("keeps tasks that wait on nothing in one row, in plan order", () => {
    const graph = taskGraph([task("a"), task("b"), task("c")], [], everything);
    expect(rows(graph)).toEqual([["a", "b", "c"]]);
    expect(graph.edges).toEqual([]);
    expect(graph.nodes.map((node) => (node.kind === "task" ? node.number : 0))).toEqual([1, 2, 3]);
  });

  it("places a planned task after the live ones, its arrows marked as planned", () => {
    const graph = taskGraph(
      [task("design")],
      [task("api", ["design"]), task("tests", ["api"])],
      everything,
    );
    expect(rows(graph)).toEqual([["design"], ["api"], ["tests"]]);
    expect(graph.nodes.map((node) => node.kind === "task" && node.draft)).toEqual([
      false,
      true,
      true,
    ]);
    expect(graph.edges.every((edge) => edge.draft)).toBe(true);
  });

  it("puts a card outside the requirement above the first row, and drops one that is gone", () => {
    const graph = taskGraph(
      [task("api", ["auth", "deleted"]), task("form")],
      [],
      (blocker) => blocker === id("auth"),
    );
    expect(rows(graph)).toEqual([["auth"], ["api", "form"]]);
    expect(graph.nodes[0]).toMatchObject({ kind: "external", cardId: id("auth") });
    expect(graph.edges).toMatchObject([{ from: id("auth"), to: id("api"), external: true }]);
  });

  it("does not hang on tasks that wait on each other, and drops the wait closing the loop", () => {
    const graph = taskGraph(
      [task("a", ["c"]), task("b", ["a"]), task("c", ["b"]), task("self", ["self"])],
      [],
      everything,
    );
    // Walking up from "a" reaches "b", whose wait on "a" would close the loop.
    expect(rows(graph)).toEqual([["b", "self"], ["c"], ["a"]]);
    expect(links(graph)).toEqual(["c>a", "b>c"]);
  });

  it("puts a sub-requirement among the tasks, wired both ways, and numbers only the tasks", () => {
    const refunds = { ...task("refunds", ["api"]), partOfCardId: id("pay") };
    const graph = taskGraph(
      [task("api"), task("tests", ["api"]), refunds, task("ship", ["tests", "refunds"])],
      [],
      everything,
    );
    expect(rows(graph)).toEqual([["api"], ["tests", "refunds"], ["ship"]]);
    expect(links(graph)).toEqual(["api>tests", "api>refunds", "tests>ship", "refunds>ship"]);
    expect(graph.edges.some((edge) => edge.external)).toBe(false);
    expect(
      graph.nodes.map((node) => (node.kind === "task" ? [name(node), node.sub, node.number] : [])),
    ).toEqual([
      ["api", false, 1],
      ["tests", false, 2],
      ["refunds", true, 0],
      ["ship", false, 3],
    ]);
  });

  it("draws an arrow straight down when the two cards line up", () => {
    const graph = taskGraph([task("a"), task("b", ["a"])], [], everything);
    expect(graph.edges[0]!.path).toMatch(/^M (\S+) \S+ V \S+$/);
  });
});
