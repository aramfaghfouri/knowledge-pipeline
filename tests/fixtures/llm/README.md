# LLM fixtures

Per decision #9A, tests mock the SDK boundary (not HTTP). Each fixture is a JSON file capturing one test's worth of canned `messages.create` responses.

## Layout

```
tests/fixtures/llm/
├── <agent>/
│   └── <test-name>.json
```

Path convention is enforced by `loadFixture(agent, testName)` in `tests/llm-mock.ts`.

## Format

```json
{
  "agent": "impact_mapper",
  "test_name": "add_new_module",
  "recorded_at": "2026-05-04T16:00:00Z",
  "entries": [
    {
      "expect": { "model": "claude-sonnet-4-6", "messages_count": 1 },
      "response": { /* full MessageResponse — see src/agents/sdk-types.ts */ },
      "error": { "name": "...", "message": "...", "status": 401 }
    }
  ]
}
```

Each entry is consumed in order on successive `client.messages.create()` calls. An entry is either a `response` OR an `error` — never both.

## Hand-crafted vs recorded

The fixtures shipped today are **hand-crafted** — written by humans before any real API access. They're labeled `_note` in the JSON and represent typical-case responses. They're sufficient for:

- Wiring tests (proving the agent → runner → mock plumbing works)
- Regression tests on the prompt/output contract
- Testing fallback paths

For prompt-quality validation you want **recorded fixtures** captured against the real API. To record:

```bash
ANTHROPIC_API_KEY=sk-... pnpm record:fixtures
```

(The `record:fixtures` script is a Phase 2 deliverable that's pending — it's straightforward to write once you have an API key in hand. For now, hand-craft new fixtures by copying an existing one and editing the `input` payload.)

## Adding a new fixture

1. Create the directory `tests/fixtures/llm/<agent>/` if it doesn't exist.
2. Add `<test-name>.json` with `agent`, `test_name`, and `entries[]`.
3. In your test, call `loadFixture("<agent>", "<test-name>")` to get a `MockAnthropicClient` pre-populated with those responses.
4. Pass that client into `runLLMAgent` deps.

## When fixtures go stale

If a prompt changes, the prompt-version hash in the memo key changes (decision #10A) and the cached output becomes invalid. The test's recorded response may also become unrealistic — model behavior shifts with prompt edits.

When this happens:
- Re-record via `pnpm record:fixtures` if you have API access.
- Or hand-edit the fixture's `input` payload to match the new expected output and document it in the `_note` field.

The fixture directory is committed to git intentionally — fixtures are reviewable artifacts. PRs that change a prompt should land with their fixture updates in the same commit.
