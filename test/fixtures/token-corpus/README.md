Real (trimmed) tool outputs, captured from this server, used to pin `estimateTokens`
against a real tokenizer in `test/tokens-calibration.test.ts`. Add a file here whenever
a tool starts emitting a materially different shape of text.

Regenerate with `npm run build && node scripts/capture-corpus.mjs` (`--check` reports
drift without writing). Do not hand-edit: a hand-edited fixture silently stops being
real output, which is the one property this corpus needs.

The capture is machine- and commit-specific — `project_overview` and `repo_map` print
the absolute workspace path, and every `#id` depends on indexing order. Expect a diff
whenever the repo itself changes; what matters is that the shapes stay representative.

`adv-*.txt` are adversarial, not captured: high-entropy and whitespace-heavy shapes that
the real corpus does not contain but `readSnippet` and the cursor footer do emit. They
exist to keep the never-under-count guarantee honest.
