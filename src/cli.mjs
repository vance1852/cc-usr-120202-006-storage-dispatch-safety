#!/usr/bin/env node
import process from "node:process";
import fs from "node:fs";
import path from "node:path";
import { buildHandoverSite, applyBefore, refreshOnline } from "./scenario.mjs";

/**
 * Offline operator console for the synthetic handover scenario.
 *
 * It never touches the network and never controls a real device.  Everything it
 * prints is derived from the local scenario document plus the domain model in
 * `src/`.
 *
 * Usage:
 *   node src/cli.mjs capability <scenario.json> <at>
 *   node src/cli.mjs delivery   <scenario.json> <windowId> <at>
 *   node src/cli.mjs next       <scenario.json> <from> <to> <asOf>
 *   node src/cli.mjs risk       <scenario.json> <at>
 *   node src/cli.mjs handover   <scenario.json> <at> [nextFrom nextTo]
 */

const HELP = `用法：
  node src/cli.mjs capability <scenario.json> <at>            站内为何得到当前可调能力
  node src/cli.mjs delivery   <scenario.json> <windowId> <at>  对外承诺兑现到何种程度
  node src/cli.mjs next       <scenario.json> <from> <to> <asOf> 下一窗口还能承诺多少
  node src/cli.mjs risk       <scenario.json> <at>            找出有风险且未结清的窗口
  node src/cli.mjs handover   <scenario.json> <at> [nextFrom nextTo] 等待期间哪部分可兑现、改约是否被外部接收、下一窗口还能承诺多少
`;

const [, , command, ...args] = process.argv;

if (!command || command === "--help" || command === "-h") {
  console.log(HELP);
  process.exit(command ? 0 : 2);
}

function loadScenario(file) {
  const scenario = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  const site = buildHandoverSite(scenario.contract);
  const handles = applyBefore(site, scenario, { aUnits: 6 });
  return { scenario, site, handles };
}

function loadAt(file, at) {
  const { scenario, site, handles } = loadScenario(file);
  refreshOnline(site, at);
  return { site, scenario, handles };
}

function parser(extra) {
  if (args.length < extra) {
    console.error("参数不足\n" + HELP);
    process.exit(2);
  }
}

try {
  switch (command) {
    case "capability": {
      parser(2);
      const [file, at] = args;
      const { site } = loadAt(file, Number(at));
      const report = site.capabilityReport(Number(at));
      console.log(JSON.stringify({
        at: report.at,
        advertised: report.advertised,
        confirmedSum: report.confirmedSum,
        clusters: report.clusters.map((cluster) => ({
          clusterId: cluster.clusterId,
          nominalPower: cluster.nominalPower,
          confirmedPower: cluster.confirmedPower,
          why: cluster.causes.length ? cluster.causes.map((cause) => cause.code) : ["confirmed"],
        })),
        unverifiedOfflineAutonomy: report.unverifiedOfflineAutonomy,
      }, null, 2));
      break;
    }
    case "delivery": {
      parser(3);
      const [file, windowId, at] = args;
      const { site, handles } = loadAt(file, Number(at));
      const commitmentId = site.listCommitments().find((item) => item.windowId === windowId)?.id ?? handles.commitmentA;
      const detail = site.explainCommitment(commitmentId, Number(at));
      console.log(JSON.stringify({
        window: detail.commitment,
        effectiveUnits: detail.delivery.effectiveUnits,
        proven: detail.delivery.proven,
        restricted: detail.delivery.restricted,
        unknown: detail.delivery.unknown,
        status: detail.delivery.status,
        pendingRevision: detail.pendingRevision,
        configurations: detail.configurations,
      }, null, 2));
      break;
    }
    case "next": {
      parser(4);
      const [file, from, to, asOf] = args;
      const { site } = loadAt(file, Number(asOf));
      console.log(JSON.stringify(site.nextWindowAvailability({ from: Number(from), to: Number(to), asOf: Number(asOf) }), null, 2));
      break;
    }
    case "risk": {
      parser(2);
      const [file, at] = args;
      const { site } = loadAt(file, Number(at));
      const result = site.findOpenRiskWindow(Number(at));
      console.log(JSON.stringify(result ?? { message: "没有处于风险且未结清的窗口" }, null, 2));
      break;
    }
    case "handover": {
      parser(2);
      const [file, at, nextFrom, nextTo] = args;
      const { site, handles } = loadAt(file, Number(at));
      const board = site.handoverBoard({
        commitmentId: handles.commitmentA,
        at: Number(at),
        nextFrom: nextFrom === undefined ? undefined : Number(nextFrom),
        nextTo: nextTo === undefined ? undefined : Number(nextTo),
      });
      console.log(JSON.stringify(board, null, 2));
      break;
    }
    default:
      console.error(`未知命令：${command}\n` + HELP);
      process.exit(2);
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.code ?? error.name, message: error.message, details: error.details ?? {} }, null, 2));
  process.exit(1);
}
