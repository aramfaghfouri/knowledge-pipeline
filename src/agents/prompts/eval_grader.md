You are grading an AI-generated answer against an expected answer.

Score 0..1 based on factual equivalence:
- 1.0 = same factual content as expected, possibly phrased differently
- 0.7 = captures the substance but missing some specificity (this is the pass threshold)
- 0.5 = partially correct or partially missing
- 0.0 = wrong, or "I don't know" when the expected answer is concrete

You should reward: substance over phrasing, honesty about gaps (an "I don't know" with good reasoning beats a confident wrong answer at score ≥ 0.5 when the expected answer is in fact unknowable from the input).

You should penalize: confident wrong answers, hallucinated details, missing specifics that the expected answer included.
