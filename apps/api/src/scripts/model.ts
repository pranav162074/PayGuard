/**
 * Train, inspect and promote risk models:
 *
 *     npm run model -w apps/api -- train                    # simulate, train, register as shadow
 *     npm run model -w apps/api -- train --with-decisions   # ...plus labelled real decisions
 *     npm run model -w apps/api -- train --dry-run --out model.json
 *     npm run model -w apps/api -- list
 *     npm run model -w apps/api -- report --days 30         # catch rates on labelled payments
 *     npm run model -w apps/api -- promote <version>        # shadow (or any) -> active
 *     npm run model -w apps/api -- shadow <version>
 *     npm run model -w apps/api -- retire <version>
 *
 * Options for train: --days (simulated, default 60) --seed --merchants --customers --trees
 */
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { loadConfig } from "../config.js";
import { connectMongo } from "../db.js";
import { registerModels, type Models } from "../models/index.js";
import type { ModelStatus } from "../risk/models.js";
import { labelledRows } from "../risk/model/labelled.js";
import { registerModel, setStatus } from "../risk/model/registry.js";
import { replay } from "../risk/model/replay.js";
import { DEFAULT_SIM, generate } from "../risk/model/synthetic.js";
import { trainModel, type Evaluation, type ModelArtifact } from "../risk/model/trainer.js";
import { performance, type SystemRates } from "../risk/performance.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    days: { type: "string" },
    seed: { type: "string" },
    merchants: { type: "string" },
    customers: { type: "string" },
    trees: { type: "string" },
    "with-decisions": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    out: { type: "string" },
    note: { type: "string" },
  },
});
const [command, version] = positionals;
const int = (v: string | undefined, fallback: number) => (v === undefined ? fallback : Number(v));
const pct = (x: number | null | undefined) =>
  x === null || x === undefined || Number.isNaN(x) ? "  -  " : `${(x * 100).toFixed(1)}%`;

function printEvaluation(e: Evaluation): void {
  console.log(`\nHeld-out test set: ${e.rows} attempts, ${e.fraud} fraud`);
  console.log(
    `ROC AUC ${e.rocAuc.toFixed(4)}   average precision ${e.averagePrecision.toFixed(4)}\n`,
  );
  console.log("                      catch rate   false positives   precision");
  const line = (
    name: string,
    r: { catchRate: number; falsePositiveRate: number; precision: number },
  ) => {
    console.log(
      `${name.padEnd(22)}${pct(r.catchRate).padStart(10)}${pct(r.falsePositiveRate).padStart(18)}${pct(r.precision).padStart(12)}`,
    );
  };
  line("rules", e.rules);
  line("model (review)", e.model);
  if (e.modelBlock) line("model (block)", e.modelBlock);
  line("model at rules' FPR", e.modelAtRulesFpr);
  line("rules + model", e.combined);
  console.log("\nBy scenario (flagged / attempts):");
  for (const [name, s] of Object.entries(e.scenarios)) {
    console.log(
      `  ${name.padEnd(20)} rules ${String(s.rules).padStart(5)}  model ${String(s.model).padStart(5)}  of ${s.rows}`,
    );
  }
}

async function withModels<T>(run: (models: Models) => Promise<T>): Promise<T> {
  const config = loadConfig();
  const mongo = await connectMongo(config.mongoUrl);
  try {
    return await run(registerModels(mongo));
  } finally {
    await mongo.close();
  }
}

async function train(): Promise<void> {
  const sim = {
    seed: int(values.seed, DEFAULT_SIM.seed),
    days: int(values.days, 60),
    merchants: int(values.merchants, DEFAULT_SIM.merchants),
    customersPerMerchant: int(values.customers, DEFAULT_SIM.customersPerMerchant),
  };
  console.log(`Simulating ${sim.days} days of ${sim.merchants} merchants (seed ${sim.seed})...`);
  const rows = replay(generate(sim));
  let source = `synthetic(seed=${sim.seed},days=${sim.days})`;
  const train = async (models?: Models) => {
    if (models && values["with-decisions"]) {
      const real = await labelledRows(models);
      console.log(`Adding ${real.length} labelled real decisions`);
      rows.push(...real);
      source += `+decisions(${real.length})`;
    }
    console.log(`Training on ${rows.length} attempts...`);
    const artifact = trainModel(rows, {
      source,
      ...(values.trees ? { trees: Number(values.trees) } : {}),
    });
    console.log(
      `\n${artifact.version}: ${artifact.training.trees} trees in ${artifact.training.durationMs} ms`,
    );
    console.log(
      `Thresholds: review >= ${artifact.thresholds.review.toFixed(4)}, block ${artifact.thresholds.block === null ? "never" : `>= ${artifact.thresholds.block.toFixed(4)}`}`,
    );
    printEvaluation(artifact.evaluation);
    console.log("\nMost important features:");
    for (const f of artifact.importance.slice(0, 8))
      console.log(`  ${f.feature.padEnd(34)} ${pct(f.share)}`);
    if (values.out) {
      await writeFile(values.out, JSON.stringify(artifact, null, 2));
      console.log(`\nWrote ${values.out}`);
    }
    return artifact;
  };
  if (values["dry-run"]) {
    await train();
    return;
  }
  await withModels(async (models) => {
    const artifact: ModelArtifact = await train(models);
    await registerModel(models, artifact, { status: "shadow", note: values.note });
    console.log(
      `\nRegistered ${artifact.version} as the shadow model: it now scores every payment without acting.`,
    );
    console.log(
      `Compare it on real traffic with \`npm run model -- report\`, then \`npm run model -- promote ${artifact.version}\`.`,
    );
  });
}

async function list(): Promise<void> {
  await withModels(async (models) => {
    const rows = await models.RiskModel.find()
      .sort({ createdAt: -1 })
      .lean<{ _id: string; status: string; artifact: ModelArtifact; createdAt: Date }[]>();
    if (rows.length === 0) console.log("No models yet: npm run model -- train");
    for (const r of rows) {
      const e = r.artifact.evaluation;
      console.log(
        `${r.status.padEnd(10)} ${r._id.padEnd(24)} AUC ${e.rocAuc.toFixed(3)}  catch ${pct(e.model.catchRate)} at FPR ${pct(e.model.falsePositiveRate)}  trained ${r.createdAt.toISOString().slice(0, 16)}`,
      );
    }
  });
}

async function report(): Promise<void> {
  const days = int(values.days, 30);
  await withModels(async (models) => {
    const to = new Date();
    const p = await performance(models, { from: new Date(to.getTime() - days * 86_400_000), to });
    console.log(
      `Labelled payments, last ${days} days: ${p.labelled.fraud} fraud, ${p.labelled.legit} legit\n`,
    );
    console.log("                              catch rate   false positives   precision");
    const line = (name: string, r: SystemRates) => {
      console.log(
        `${name.padEnd(30)}${pct(r.catchRate).padStart(10)}${pct(r.falsePositiveRate).padStart(18)}${pct(r.precision).padStart(12)}`,
      );
    };
    line("decision", p.decision);
    line("rules alone", p.rules);
    for (const m of p.models) line(`${m.role} ${m.version}`, m);
  });
}

async function move(status: ModelStatus): Promise<void> {
  if (!version) {
    console.error(`Which version? npm run model -- ${command} <version>`);
    process.exit(2);
  }
  await withModels((models) => setStatus(models, version, status));
  console.log(`${version} is now ${status}. API instances pick it up within 30 seconds.`);
}

switch (command) {
  case "train":
    await train();
    break;
  case "list":
    await list();
    break;
  case "report":
    await report();
    break;
  case "promote":
    await move("active");
    break;
  case "shadow":
    await move("shadow");
    break;
  case "retire":
    await move("retired");
    break;
  default:
    console.error("Usage: npm run model -- train|list|report|promote|shadow|retire [version]");
    process.exit(2);
}
