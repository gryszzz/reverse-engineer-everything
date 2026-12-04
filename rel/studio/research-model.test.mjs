import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askWithEvidence,
  costFromUsage,
  providerCall,
  verifyAnswer,
} from "./research-model.mjs";

const env = {
  REE_MODEL_API_KEY: "test-key",
  REE_MODEL_PROVIDER: "openai",
  REE_MODEL_BASE_URL: "https://example.test/v1",
  REE_MODEL_NAME: "test-model",
  REE_MODEL_BUDGET_USD: "0.05",
  REE_MODEL_USD_PER_MILLION: "2",
};

test("the verifier drops a claim that cites no retrieved Evidence id", () => {
  const result = verifyAnswer(
    {
      facts: [
        { text: "Imports are inferred.", evidence_ids: ["ev_kept"] },
        { text: "Settings live in main.", evidence_ids: [] },
        { text: "Invented.", evidence_ids: ["ev_other"] },
      ],
      hypotheses: ["The feature might start in cli.mjs."],
      unknowns: ["Runtime behavior is unknown."],
    },
    ["ev_kept"],
  );
  assert.equal(result.facts.length, 1);
  assert.equal(result.facts[0].text, "Imports are inferred.");
  assert.equal(result.rejected.length, 2);
  assert.equal(result.hypotheses.length, 1);
});

test("a missing usage field leaves cost unknown", () => {
  const cost = costFromUsage({}, 2);
  assert.equal(cost.status, "unknown");
  assert.equal(cost.usd, null);
});

test("an over-budget response does not keep model claims", async () => {
  let called = 0;
  const result = await askWithEvidence({
    env,
    question: "Where does search start?",
    evidenceIds: ["ev_kept"],
    passages: "Evidence ev_kept. search.mjs exports searchNotes.",
    complete: async (call) => {
      called += 1;
      assert.equal(call.tool.arguments.model, "test-model");
      assert.equal(JSON.stringify(call.tool).includes("test-key"), false);
      assert.equal(call.headers.authorization, "Bearer test-key");
      return {
        ok: true,
        text: JSON.stringify({
          facts: [
            { text: "searchNotes is exported.", evidence_ids: ["ev_kept"] },
          ],
          hypotheses: [],
          unknowns: [],
        }),
        usage: { total_tokens: 100_000_000 },
      };
    },
  });
  assert.equal(called, 1);
  assert.equal(result.remote_calls, "called");
  assert.equal(result.over_budget, true);
  assert.equal(
    result.stages.find((stage) => stage.id === "REPORTER").facts.length,
    0,
  );
});

test("a cited fact is kept and the tool call is recorded", async () => {
  const result = await askWithEvidence({
    env,
    question: "How does it handle settings?",
    evidenceIds: ["ev_kept"],
    passages: "Evidence ev_kept.",
    complete: async () => ({
      ok: true,
      text: JSON.stringify({
        facts: [
          { text: "The record names search.mjs.", evidence_ids: ["ev_kept"] },
          { text: "No citation.", evidence_ids: [] },
        ],
        hypotheses: ["Settings might be flags."],
        unknowns: ["No settings table was retrieved."],
      }),
      usage: null,
    }),
  });
  assert.equal(result.cost.status, "unknown");
  const reporter = result.stages.find((stage) => stage.id === "REPORTER");
  assert.match(reporter.facts[0], /ev_kept/);
  assert.match(reporter.unknowns.join(" "), /Rejected/);
  assert.deepEqual(reporter.hypotheses, ["Settings might be flags."]);
});

test("no key refuses the call before complete", async () => {
  let called = false;
  const result = await askWithEvidence({
    env: {},
    question: "Where?",
    evidenceIds: ["ev_kept"],
    passages: "Evidence ev_kept.",
    complete: async () => {
      called = true;
      return { ok: true, text: "{}", usage: null };
    },
  });
  assert.equal(called, false);
  assert.equal(result.remote_calls, "refused");
});

test("xAI and Anthropic calls use their request shapes", () => {
  const xai = providerCall(
    {
      provider: "xai",
      model: "grok",
      base_url: "https://api.x.ai/v1",
      max_tokens: 600,
      key: "secret",
    },
    "question",
  );
  assert.equal(xai.url, "https://api.x.ai/v1/chat/completions");
  assert.equal(xai.tool.arguments.provider, "xai");
  const anthropic = providerCall(
    {
      provider: "anthropic",
      model: "claude",
      base_url: "ignored",
      max_tokens: 600,
      key: "secret",
    },
    "question",
  );
  assert.equal(anthropic.url, "https://api.anthropic.com/v1/messages");
  assert.equal(anthropic.headers["x-api-key"], "secret");
  assert.equal(JSON.stringify(anthropic.tool).includes("secret"), false);
});

for (const budget of ["0", "-1", "not-a-number"]) {
  test(`model research refuses a zero or invalid budget (${budget}) before calling the provider`, async () => {
    let calls = 0;
    const result = await askWithEvidence({
      env: { ...env, REE_MODEL_BUDGET_USD: budget },
      question: "Where?",
      evidenceIds: ["ev_kept"],
      passages: "Evidence ev_kept.",
      complete: async () => {
        calls += 1;
        return { ok: true, text: '{"facts":[]}', usage: { total_tokens: 10 } };
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.remote_calls, "refused");
    assert.match(result.remote_reason, /REE_MODEL_BUDGET_USD/u);
  });
}

const researchInput = {
  env,
  question: "Where is the entry point?",
  evidenceIds: ["ev_kept"],
  passages: "Evidence ev_kept.",
};
const emptyAnswer = {
  ok: true,
  text: '{"facts":[]}',
  usage: { total_tokens: 10 },
};

for (const rate of [undefined, "", "0", "-1", "NaN", "Infinity"]) {
  test(`research refuses missing or invalid pricing (${rate}) before calling`, async () => {
    let calls = 0;
    const result = await askWithEvidence({
      ...researchInput,
      env: { ...env, REE_MODEL_USD_PER_MILLION: rate },
      complete: async () => {
        calls += 1;
        return emptyAnswer;
      },
    });
    assert.equal(calls, 0);
    assert.equal(result.remote_calls, "refused");
    assert.match(result.remote_reason, /REE_MODEL_USD_PER_MILLION/u);
  });
}

test("positive budgets are checked before the provider gets a request", async () => {
  let calls = 0;
  const complete = async () => {
    calls += 1;
    return emptyAnswer;
  };
  const budgetEnv = { ...env, REE_MODEL_BUDGET_USD: "0.003" };
  const tooSmall = await askWithEvidence({
    ...researchInput,
    env: { ...env, REE_MODEL_BUDGET_USD: "0.000001" },
    complete,
  });
  assert.equal(tooSmall.remote_calls, "refused");
  assert.match(tooSmall.remote_reason, /Estimated cost/u);
  const longPrompt = await askWithEvidence({
    ...researchInput,
    env: budgetEnv,
    passages: "🌱".repeat(2000),
    complete,
  });
  assert.equal(longPrompt.remote_calls, "refused");
  assert.equal(calls, 0);

  const fits = await askWithEvidence({
    ...researchInput,
    env: budgetEnv,
    complete,
  });
  assert.equal(fits.remote_calls, "called");
  assert.equal(calls, 1);
});

test("identical in-flight requests share one provider call but later requests do not", async () => {
  let calls = 0;
  const gate = Promise.withResolvers();
  const complete = async () => {
    calls += 1;
    await gate.promise;
    return emptyAnswer;
  };
  const a = askWithEvidence({
    ...researchInput,
    requestScope: ["root", "project"],
    complete,
  });
  const b = askWithEvidence({
    ...researchInput,
    requestScope: ["root", "project"],
    complete,
  });
  await Promise.resolve();
  assert.equal(calls, 1);
  gate.resolve();
  const [first, second] = await Promise.all([a, b]);
  assert.deepEqual(first, second);
  await askWithEvidence({
    ...researchInput,
    requestScope: ["root", "project"],
    complete,
  });
  assert.equal(calls, 2);
});

test("requests differing in project, prompt, or credential do not get merged", async () => {
  let calls = 0;
  const complete = async () => {
    calls += 1;
    return emptyAnswer;
  };
  await Promise.all([
    askWithEvidence({ ...researchInput, requestScope: "first", complete }),
    askWithEvidence({ ...researchInput, requestScope: "other", complete }),
    askWithEvidence({
      ...researchInput,
      requestScope: "first",
      question: "A different question?",
      complete,
    }),
    askWithEvidence({
      ...researchInput,
      requestScope: "first",
      env: { ...env, REE_MODEL_API_KEY: "other-fake-key" },
      complete,
    }),
  ]);
  assert.equal(calls, 4);
});

test("a shared failure clears the in-flight request without starting an automatic retry", async () => {
  let calls = 0;
  const complete = async () => {
    calls += 1;
    if (calls === 1) throw new Error("mock timeout");
    return emptyAnswer;
  };
  const request = { ...researchInput, complete };
  const outcomes = await Promise.allSettled([
    askWithEvidence(request),
    askWithEvidence(request),
  ]);
  assert.deepEqual(
    outcomes.map((outcome) => outcome.status),
    ["rejected", "rejected"],
  );
  assert.equal(calls, 1);
  assert.equal((await askWithEvidence(request)).remote_calls, "called");
  assert.equal(calls, 2);
});
