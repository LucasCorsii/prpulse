import { describe, expect, it } from "vitest";
import { createDeliveryRegistry } from "../src/dedupe.js";

describe("createDeliveryRegistry", () => {
  it("primeira entrega de um id não é duplicada e fica registrada", () => {
    const registry = createDeliveryRegistry();

    expect(registry.seen("aaa-111")).toBe(false);
    expect(registry.size).toBe(1);
  });

  it("mesmo id de novo é reconhecido como reenvio, quantas vezes vier", () => {
    const registry = createDeliveryRegistry();
    registry.seen("aaa-111");

    expect(registry.seen("aaa-111")).toBe(true);
    expect(registry.seen("aaa-111")).toBe(true);
    expect(registry.size).toBe(1);
  });

  it("ids diferentes são independentes", () => {
    const registry = createDeliveryRegistry();

    expect(registry.seen("aaa-111")).toBe(false);
    expect(registry.seen("bbb-222")).toBe(false);
    expect(registry.seen("aaa-111")).toBe(true);
    expect(registry.seen("bbb-222")).toBe(true);
    expect(registry.size).toBe(2);
  });

  it("id vazio nunca conta como duplicado", () => {
    const registry = createDeliveryRegistry();

    expect(registry.seen("")).toBe(false);
    expect(registry.seen("")).toBe(false);
    expect(registry.size).toBe(0);
  });

  it("registros são independentes entre instâncias", () => {
    const first = createDeliveryRegistry();
    const second = createDeliveryRegistry();
    first.seen("aaa-111");

    expect(second.seen("aaa-111")).toBe(false);
  });

  it("ao encher, esquece o id mais antigo e mantém os recentes", () => {
    const registry = createDeliveryRegistry(3);
    registry.seen("1");
    registry.seen("2");
    registry.seen("3");

    expect(registry.seen("4")).toBe(false);
    expect(registry.size).toBe(3);
    expect(registry.seen("2")).toBe(true);
    expect(registry.seen("3")).toBe(true);
    expect(registry.seen("4")).toBe(true);
    expect(registry.seen("1")).toBe(false); // evictado: volta a ser "novo"
  });

  it("reenvio renova o id, que sobrevive à evicção", () => {
    const registry = createDeliveryRegistry(2);
    registry.seen("1");
    registry.seen("2");
    expect(registry.seen("1")).toBe(true); // "1" vira o mais recente

    registry.seen("3"); // evicta "2"

    expect(registry.seen("1")).toBe(true);
    expect(registry.seen("2")).toBe(false);
  });
});
