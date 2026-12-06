---
name: active-learning
description: Football model active learning: when a prediction is wrong (or right but far off from the actual result), compare that match's parameters against its actual result, attribute the error to the culprit signal, correct that match alone, and learn a rule from the corrections. Triggers on 错了怎么改, 每次猜错的, 拿参数和实际赛果对比, 哪个信号推错了, 每场各改各的, 猜对的也要核实, 差得太多.
---

# Active Learning

The football model learns from its mistakes one match at a time. This is the loop 郝爷 ordered (2026-12-07 05:16, expanded 06:08 and 06:12).

## The rule (his words)

错的那场，拿它的参数跟实际赛果对比，哪个信号推错了就改哪个。每次猜错的场都按这条，各改各的。猜对的也要核实，预测跟实际赛果差得太多的对场也按同一条改。

## When to use it

- A prediction was wrong (wrong side, or predicted draw but actual was a win, etc.)
- A prediction was right on side but far off from the actual result (see standard below)
- He asks 错了怎么改、为什么错、哪个信号推错了

## Far-off standard (confirmed 2026-12-07 06:12)

A correct match counts as far off when it was selected, guessed the right side, but the shaped probability given to the actual outcome is below 0.40. Correct matches average 0.56 on this number; below 0.40 is the bottom 7% or so. Target: lift the actual outcome's number above 0.45 while keeping the side right.

## Attribution: find the culprit

Decompose the (predicted class minus actual class) logit difference exactly into the 12 factors plus intercept plus research features. The largest contributor is the culprit. This is exact arithmetic, not a guess.

Measured on train, 986 wrong matches: culprits concentrate on xg_att_diff (288) and att_diff (163). The culprit is the top-margin contributor in about 75% of wrong matches. Wrong matches have smaller margins (median 0.52 vs 0.85 for right ones).

## Per-match correction

For each wrong (or far-off) match, find the minimal change to that match's own effective weights that flips the prediction to the actual outcome (or lifts the actual number above 0.45):

- Try 1 factor, then 2 (damp or amplify). If 1-2 factors cannot flip it, move more factors, no cap. The intercept may move too.
- The change belongs to that match alone. Never copy one match's fix to all matches. Copying the Leeds vs Tottenham fix globally cost 105 down to 102.
- A factor that keeps inflating the data gets deleted. His 2026-12-07 06:25 order: xg_att_diff and att_diff are the top two culprits.

## Learn a rule from the corrections

From the per-match corrections, learn a rule R that is computable from pre-match features only, learnable and evolvable (a gene), not hardcoded. Example form: when the margin is below threshold T, damp the top contributor by strength s; T and s swept on train for net flips.

Honest finding (2026-12-07 06:20, offline): the rule did not work. R1 (median damp ratio 0.243, T=0.2, s=0.5) gave test 105 down to 102, wrong to right 0. The ceiling is low (test oracle max plus 8), pre-match features cannot tell hero from culprit (AUC 0.66), and damping squeezes correct matches out of selection. The per-match correction itself still stands as his method. The rule failing does not void it.

## Where the work happens

Offline copy only (~/workspace/unified-system-permatch/). Never touch live, never push, no go-live without his nod. Copy ratings-cache.json into any offline copy or 4 research features silently zero out (the 105 vs 101 false result, 2026-12-07 05:10).

## Reporting

Counts only. No percentages, no Brier decimals, no division. Report: test correct before and after, wrong to right, right to wrong, net, and 2-3 examples each with the actual score (before three numbers, after three numbers, what changed).

## Blame

错在参数，不在比赛. Never say a match "can't be flipped" when the search was capped at 1-2 factors. That blames the match for the parameters' fault. If the model gives 0.714 to a side that drew 3-3, the parameters overrated that side.
