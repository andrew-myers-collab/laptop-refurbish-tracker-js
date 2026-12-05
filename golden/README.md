# Golden files

Every file here comes from a run of the Python original (`laptop-refurbish-tracker`) on synthetic data.
The port must give the same output.

- `clean-workflow.json`: two laptops, one walked to HANDED_OUT with a report file. `check` gives no findings, exit 0.
- `sample-planted.json`: the 40-laptop sample (today 2026-03-01) with planted defects, refused actions, and all report formats.
- `sample-later-date.json`: the same sample at 2026-04-15 (age warnings change). Its `db` entry is the unchanged sample database.
- `edge-rules.json`: storage `none`, version compare, two-person check, hold, test fail then pass, re-image, hand-out refusals, three failed wipes.
- `input-errors.json`: missing files, bad values, wrong options, bad date. Exit code 2 each.
- `demo.txt` and `demo.exit`: stdout and exit code of `demo`.

Format of a scenario: `setup` (`empty`, `empty-uninit`, or `sample`), `today`, and `steps`. A step holds the
`args` (after the global options `--db refurb.db --today <today>`), the `exit` code, `stdout`, and `stderr`.
`db` is the content of the six data tables after the last step (the `config` table is not compared).
Input files that the steps name (`tools.json`, `tools-empty.json`, `bad.json`, `report.txt`) are written by the test.

The original is Python. Its messages from Python itself (argparse usage text, JSON parse text, ISO date text)
cannot match word for word. The tests check only the exit code and that stderr is not empty for these.
