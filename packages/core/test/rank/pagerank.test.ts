import { describe, expect, it } from "vitest";
import { rankGraph, sortByScore, type RankEdge } from "../../src/index.ts";

/** Builds a graph from "A>B" strings (strength 1, confidence 1 unless given). */
function graph(nodes: string, edges: (string | [string, number, number])[]): { nodes: string[]; edges: RankEdge[] } {
  return {
    nodes: nodes.split(" ").sort(),
    edges: edges.map((e) => {
      const [pair, strength, confidence] = typeof e === "string" ? [e, 1, 1] : e;
      const [from, to] = pair.split(">") as [string, string];
      return { from, to, strength, confidence };
    }),
  };
}

const sum = (scores: Map<string, number>) => [...scores.values()].reduce((a, b) => a + b, 0);
const score = (scores: Map<string, number>, id: string) => scores.get(id) ?? Number.NaN;

describe("rankGraph (PageRank)", () => {
  it("A→B a mano: B colgante redistribuye su masa; suma 1", () => {
    // r_A = 0.15/2 + 0.85·r_B/2 ; r_A + r_B = 1  →  r_A = 0.5/1.425
    const { scores, converged } = rankGraph(graph("A B", ["A>B"]));
    expect(converged).toBe(true);
    expect(score(scores, "A")).toBeCloseTo(0.5 / 1.425, 9);
    expect(score(scores, "B")).toBeCloseTo(1 - 0.5 / 1.425, 9);
    expect(sum(scores)).toBeCloseTo(1, 12);
  });

  it("ciclo: todos iguales", () => {
    const { scores } = rankGraph(graph("A B C", ["A>B", "B>C", "C>A"]));
    for (const id of ["A", "B", "C"]) expect(score(scores, id)).toBeCloseTo(1 / 3, 9);
  });

  it("cadena: el score crece hacia el final", () => {
    const { scores } = rankGraph(graph("A B C", ["A>B", "B>C"]));
    expect(score(scores, "C")).toBeGreaterThan(score(scores, "B"));
    expect(score(scores, "B")).toBeGreaterThan(score(scores, "A"));
  });

  it("estrella: el centro arriba, las hojas iguales entre sí", () => {
    const { scores } = rankGraph(graph("C L1 L2 L3", ["L1>C", "L2>C", "L3>C"]));
    expect(sortByScore(scores)[0]?.[0]).toBe("C");
    expect(score(scores, "L1")).toBeCloseTo(score(scores, "L2"), 12);
    expect(score(scores, "L2")).toBeCloseTo(score(scores, "L3"), 12);
  });

  it("nodo aislado: no queda en cero, recibe teleport como cualquier otro", () => {
    const { scores } = rankGraph(graph("A B D", ["A>B"]));
    expect(score(scores, "D")).toBeGreaterThan(0);
    expect(score(scores, "D")).toBeCloseTo(score(scores, "A"), 12); // both only get teleport
    expect(sum(scores)).toBeCloseTo(1, 12);
  });

  it("confianza < 1: la arista transmite menos y la masa fugada vuelve al teleport (suma 1)", () => {
    const full = rankGraph(graph("A B C", ["A>B", "C>A"])).scores;
    const half = rankGraph(graph("A B C", [["A>B", 1, 0.5], "C>A"])).scores;
    expect(score(half, "B")).toBeLessThan(score(full, "B"));
    expect(sum(half)).toBeCloseTo(1, 12);
  });

  it("personalización: sube el foco y lo que está después del foco", () => {
    const g = graph("A B C D", ["A>B", "C>D"]);
    const plain = rankGraph(g).scores;
    const focused = rankGraph(g, { personalization: new Map([["A", 1]]) }).scores;
    expect(score(focused, "A")).toBeGreaterThan(score(plain, "A"));
    expect(score(focused, "B")).toBeGreaterThan(score(plain, "B")); // the neighbor, not only the focus
    expect(score(focused, "D")).toBeLessThan(score(plain, "D"));
  });

  it("determinista: misma entrada, mismo resultado y mismo orden (desempate por id)", () => {
    const g = graph("A B C D E", ["A>C", "B>C", "D>E"]);
    const one = sortByScore(rankGraph(g).scores);
    const two = sortByScore(rankGraph(g).scores);
    expect(two).toEqual(one);
    // A, B and D tie: they appear in id order.
    expect(one.map(([id]) => id).filter((id) => "ABD".includes(id))).toEqual(["A", "B", "D"]);
  });

  it("respeta el máximo de iteraciones e informa si no convergió", () => {
    const result = rankGraph(graph("A B C", ["A>B", "B>C"]), { maxIterations: 2, tolerance: 0 });
    expect(result).toMatchObject({ iterations: 2, converged: false });
  });
});
