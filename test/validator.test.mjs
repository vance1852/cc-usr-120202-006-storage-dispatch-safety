import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { checkScenario } from "../src/scenario-validator.mjs";

const url = new URL("../fixtures/scenario.json", import.meta.url);

test("校验器会指出重复的接收封装", () => {
  const value = JSON.parse(fs.readFileSync(url, "utf8"));
  value.messages.push({ ...value.messages[0], envelopeId: value.messages[0].envelopeId });
  const errors = checkScenario(value);
  assert.ok(errors.some((error) => error.includes("接收封装重复")));
});

test("校验器会指出未知设备与未知报告方", () => {
  const value = JSON.parse(fs.readFileSync(url, "utf8"));
  value.messages[0].deviceId = "not-registered";
  value.messages[1].reportedBy = "not-registered-actor";
  const errors = checkScenario(value);
  assert.ok(errors.some((error) => error.includes("未知设备")));
  assert.ok(errors.some((error) => error.includes("未知报告方")));
});

test("同一 messageId 可重复到达但 envelopeId 必须唯一", () => {
  const value = JSON.parse(fs.readFileSync(url, "utf8"));
  // The fixture itself forwards msg-002 through two different envelopes.
  const repeated = value.messages.filter((message) => message.messageId === "msg-002");
  assert.equal(repeated.length, 2);
  assert.notEqual(repeated[0].envelopeId, repeated[1].envelopeId);
});
