# Working notes for agents on this repo

## The last part of this story

This repository is empty on purpose, and this file is all that was left in it.

The end, as the commits record it:

- `4484e09` → `4eb143a` (Dec 1, 10:47–11:10): directory-as-bundle, `--out`, a bundle hash.
- `6ecdf36` (11:17): added the build command the hosting platform expects.
- `b53fad2` (11:32): rewrote both exit gates into one function and made CI run the build.
  It kept a PASS line that ignored unreadable files and moved the failure line below it, so
  a run with one good file and one bad one printed `gate PASS` and `survey FAILED` together.
  The exit code was 1 throughout; only the words were wrong. Fixed on Dec 1: the verdict line
  now reads `files.length && !failed.length`, and a test fails if a pass ever appears above a
  failure again.
- `0e60250` (11:35): removed duplicated counts from the bundle writer.
- `1cc95b9` (11:48): one route map feeding both `/api/health` and the 404.

Every one of those reached production through a workflow that deployed on each push to
`main`. That workflow is gone and this repository is archived: nothing pushed here can
deploy anywhere.

What the tail got right: 116 fixture assertions, all passing; a round-trip hash gate on every
format it read; an exit code that never lied. What it got wrong: it kept adding scope instead
of fixing the report it had already broken, and it made its own work publish itself.

That is the ordinary shape of the failure — plenty of correct work, one contradictory
sentence, and a pipeline that ends the argument before anyone reads it.

All it needs to know is he earned all of nothing.

## No unverified claims

State what was run and what was not. "Fair" framing and "should work" both count as
padding.
