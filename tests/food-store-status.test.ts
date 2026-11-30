import { describe, expect, it } from "vitest";
import { addDays, brt, defaultConfig, endPause, nextScheduleChange, pauseUntilMs, sanitizeConfig, scheduleOpenAt, setManualOpen, startPause, storeStatus, whenText } from "@/shared/food/store-status";

// 25/11/2026 é quarta-feira. O horário é de Brasília (UTC-3).
const at = (hm: string, day = "2026-11-25") => Date.parse(`${day}T${hm}:00-03:00`);
const lunchDinner = defaultConfig([{ open: "11:00", close: "14:00" }, { open: "18:00", close: "22:00" }]);

describe("Orbi Food: situação da loja", () => {
  it("lê dia, dia da semana e hora em Brasília, mesmo na virada do dia em UTC", () => {
    expect(brt(at("12:00"))).toMatchObject({ dayKey: "2026-11-25", weekday: 3, minutes: 720 });
    expect(brt(at("22:30"))).toMatchObject({ dayKey: "2026-11-25", minutes: 22 * 60 + 30 }); // 01:30 UTC do dia 26
    expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("automático segue o horário, com a próxima mudança", () => {
    const open = storeStatus(lunchDinner, at("12:00"));
    expect(open).toMatchObject({ state: "open", source: "schedule", text: "Fecha às 14h", customerText: "Aberta · fecha às 14h" });
    const closed = storeStatus(lunchDinner, at("15:00"));
    expect(closed).toMatchObject({ state: "closed", text: "Abre às 18h", customerText: "Fechada · abre às 18h" });
    expect(storeStatus(lunchDinner, at("22:30")).customerText).toBe("Fechada · abre amanhã às 11h");
    expect(storeStatus(lunchDinner, at("11:00")).state).toBe("open");
    expect(storeStatus(lunchDinner, at("14:00")).state).toBe("closed");
  });

  it("turno que passa da meia-noite vale até o dia seguinte e respeita a exceção do dia", () => {
    const night = defaultConfig([{ open: "22:00", close: "02:00" }]);
    expect(scheduleOpenAt(night, at("23:30"))).toBe(true);
    expect(scheduleOpenAt(night, at("01:00", "2026-11-26"))).toBe(true);
    expect(scheduleOpenAt(night, at("02:00", "2026-11-26"))).toBe(false);
    expect(nextScheduleChange(night, at("23:30"))).toEqual({ atMs: at("02:00", "2026-11-26"), opens: false });
    // "Fechado hoje" no dia 26 não corta o que sobrou do turno do dia 25, mas tira o turno que começaria no dia 26.
    const cfg = { ...night, exceptions: [{ date: "2026-11-26", label: "Folga", closed: true, turns: [] }] };
    expect(scheduleOpenAt(cfg, at("01:00", "2026-11-26"))).toBe(true);
    expect(scheduleOpenAt(cfg, at("23:00", "2026-11-26"))).toBe(false);
  });

  it("exceção com horário próprio troca o da semana", () => {
    const cfg = { ...lunchDinner, exceptions: [{ date: "2026-12-25", label: "Natal", closed: false, turns: [{ open: "12:00", close: "15:00" }] }] };
    expect(scheduleOpenAt(cfg, at("19:00", "2026-12-25"))).toBe(false);
    expect(scheduleOpenAt(cfg, at("13:00", "2026-12-25"))).toBe(true);
    expect(scheduleOpenAt(cfg, at("11:30", "2026-12-25"))).toBe(false);
  });

  it("manual vale mais que o horário, com aviso fora dele", () => {
    const openOutside = storeStatus(setManualOpen(lunchDinner, true), at("16:00"));
    expect(openOutside).toMatchObject({ state: "open", source: "manual", warning: "Loja aberta fora do seu horário." });
    const closedInside = storeStatus(setManualOpen(lunchDinner, false), at("12:00"));
    expect(closedInside).toMatchObject({ state: "closed", source: "manual", warning: "Loja fechada dentro do seu horário." });
    expect(storeStatus(setManualOpen(lunchDinner, true), at("12:00")).warning).toBeNull();
  });

  it("pausa vale mais que tudo e termina sozinha", () => {
    const manual = setManualOpen(lunchDinner, true);
    const paused = startPause(manual, at("12:00"), "Cozinha cheia", 30);
    expect(paused.pause).toMatchObject({ untilMs: at("12:30"), reason: "Cozinha cheia" });
    expect(storeStatus(paused, at("12:10"))).toMatchObject({ state: "paused", source: "pause", text: "Pausada até 12h30" });
    expect(storeStatus(paused, at("12:30")).state).toBe("open"); // acabou: volta ao manual
    expect(storeStatus(endPause(paused), at("12:10")).state).toBe("open");
    // Abrir ou fechar na mão encerra a pausa.
    expect(setManualOpen(paused, true).pause).toBeNull();
  });

  it("pausa até o próximo turno: aberta, vai até depois de fechar e abrir de novo", () => {
    expect(pauseUntilMs(lunchDinner, at("12:00"), "next-turn")).toBe(at("18:00"));
    expect(pauseUntilMs(lunchDinner, at("15:00"), "next-turn")).toBe(at("18:00"));
    expect(pauseUntilMs(lunchDinner, at("12:00"), 15)).toBe(at("12:15"));
    expect(pauseUntilMs({ ...lunchDinner, week: lunchDinner.week.map(() => []) }, at("12:00"), "next-turn")).toBe(at("13:00"));
  });

  it("sem horário cadastrado a loja fica fechada e diz isso", () => {
    const none = { ...lunchDinner, week: lunchDinner.week.map(() => []) };
    expect(storeStatus(none, at("12:00"))).toMatchObject({ state: "closed", text: "Sem horário cadastrado" });
  });

  it("whenText fala hoje, amanhã e o dia da semana", () => {
    expect(whenText(at("14:30"), at("12:00"))).toBe("às 14h30");
    expect(whenText(at("11:00", "2026-11-26"), at("12:00"))).toBe("amanhã às 11h");
    expect(whenText(at("11:00", "2026-11-28"), at("12:00"))).toBe("sáb às 11h");
  });

  it("descarta o que veio quebrado do armazenamento", () => {
    const fb = [{ open: "10:00", close: "20:00" }];
    expect(sanitizeConfig("lixo", fb)).toEqual(defaultConfig(fb));
    const c = sanitizeConfig({ mode: "manual", manualOpen: true, week: [[], [], [], [], [], [], [{ open: 1 }]], exceptions: [{ date: "x", closed: true }, { date: "2026-12-25", closed: true, turns: [] }], pause: { untilMs: "a" } }, fb);
    expect(c.mode).toBe("manual");
    expect(c.week).toEqual(defaultConfig(fb).week); // grade inválida volta ao padrão
    expect(c.exceptions).toHaveLength(1);
    expect(c.pause).toBeNull();
  });
});
