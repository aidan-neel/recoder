/** The benchmarks page's running text, as Markdown the kit renders with the docs' code blocks. Every figure here is in `data.ts`. */

export const INTRO = `How many real bugs Recoder finds in pull requests it has never seen, compared with the same models run through their own CLIs, and what each review costs. One run per arm on 22 held-out PRs, scored by one judge.`;

export const FRONTIER = `At xhigh, Recoder finds more bugs per PR than the raw harness for every model with a full run: Claude Sonnet 5.5 goes from 1.45 to 1.73, Claude Opus 5.5 from 1.23 to 1.41 and GPT-6.1 Terra from 1.50 to 2.23, and the share of false positives falls for all three. Recoder costs more per PR at both efforts. GPT-6.1 Terra on Recoder is the cheapest way to more than 2 bugs per PR, at $0.11.`;

export const RESULTS = `At xhigh, the raw GPT-6.2 Sol harness finds the most bugs of any full run, 2.86 per PR, with a 6.8% false-positive share. No complete arm had a false positive on a clean control PR.`;

export const LIFT = `In all six full comparisons, Recoder finds more bugs and more ±4-line clusters than the raw harness, with a lower false-positive share, and finds at least as many of the labeled bugs. GPT-6.2 Sol is not settled: its Recoder run stopped after 7 PRs, where it found 3.43 bugs per PR against 2.29 for the raw harness on the same PRs, with 16.7% false positives against 15.0% and one false positive on a clean control PR.`;

export const METHODOLOGY = `The held-out split holds 22 pull requests from \`real-pr-curated\`, a set of 57 PRs from 21 open-source repositories. Each of the 18 bug PRs introduced a bug that its project later fixed upstream; the 4 control PRs are clean changes, where any finding is a false alarm. Recoder's settings were chosen on a separate 22-PR dev split.

Every review ran blind and offline. The reviewer sees the PR's base and head, never the upstream fix, and has no network, but it can run the project's tests with pinned offline toolchains for Go, Node, Bun, Rust and Python.

**Raw harness.** Recoder's own captured review prompt for each PR, sent to the model's CLI (\`claude -p\` or \`codex exec\`) with that CLI's default system prompt and tools, in an offline sandbox. It has none of Recoder's pipeline: no Recoder toolset, no anchoring of findings to the diff, no merging of duplicates and no second pass.

**Recoder.** At xhigh, the two-pass default proposed in [pull request #281](https://github.com/aidan-neel/recoder/pull/281) (\`cf31d518\`): a second pass sees what the first found and looks for other bugs. Claude Sonnet 5.5 and Claude Opus 5.5 ran it at \`a5df9293\` behind its flag, with byte-identical prompts. At high, Recoder's single-pass native review at \`cba86bcd\`.

**Scoring.** GPT-6.1 Terra at high effort, through Codex, judges every published finding against the PR's code with the same prompts for every arm. A finding that matches a labeled bug counts toward labeled recall; any other finding the judge confirms counts as an additional bug. Bugs per PR is all confirmed bugs over scored PRs. ±4-line clusters merge confirmed findings in one file within 4 lines of each other, a conservative lower bound on distinct bugs.

**Price.** The reviewer's tokens at list prices, averaged over scored PRs. The judge adds $0.004 to $0.010 per PR, shown in each point's tip. Machine time is not counted.

### Reproduce

The xhigh Recoder rows need the two-pass default, so run them from its commit. Swap the reviewer for \`claude-code:claude-sonnet-5-5\` or \`claude-code:claude-opus-5-5\` to run the other models.

\`\`\`sh
git checkout cf31d518 && bun install
bun run recoder bench dataset add frontier-pr-v1
bun run recoder bench dataset verify real-pr-curated
bun run recoder -p bench run --dataset real-pr-curated --subset held-out --mode native --reviewer codex:gpt-6.1-terra --reviewer-effort xhigh --judge codex:gpt-6.1-terra --judge-effort high --budget-cap 50 --yes
\`\`\``;

export const LIMITATIONS = `- **One run per arm.** There are no confidence intervals. With 22 PRs, a gap of a few confirmed bugs between two arms is a lead, not a settled result.
- **A small, public set.** 22 held-out PRs from 8 repositories, only 2 of them in Rust. The PRs are public, so a model may have seen the code or the upstream fix in training.
- **One judge.** Every verdict comes from GPT-6.1 Terra, which is also one of the reviewers and may favor findings like its own.
- **A partial run.** GPT-6.2 Sol on Recoder scored 7 of 22 PRs before the Codex usage window ran out; its point and row are marked and are not comparable with full runs.
- **Two Recoder versions.** The xhigh and high results come from different Recoder commits, so the effort switch compares more than effort.`;
