# Reviewing changes

The feed says what the agent did and the terminal says what it is doing. Neither answers
the question you have after leaving it alone for an hour, which is *what is different
now* — and the honest answer to that is a diff.

## The Changes view

Open a session and pick **Changes**.

```text
moonphase/oliver-test   vs main   +2761  −0   27 files
```

You get the branch, the point it forked from, the totals, and every file it touched.
Click a file to open its patch.

## Uncommitted work counts

The diff is taken against **where the branch left the base**, and it includes the working
tree — not just what happens to be committed.

That matters more than it sounds. An agent that has written twenty files and committed
none has still changed twenty files, and a review screen that showed nothing until it
committed would be worse than not having one.

Files git has never seen are listed as `NEW`, with their lines counted in the totals and
shown in full when you open them, the same as an edit. Nothing is staged to make that
happen: what the agent has or has not added with `git add` stays exactly as it was.

A file the agent moved shows as `MV` with both names, `old/name.py → new/name.py`, and
opens to whatever changed in it on the way, even when it was moved with plain `mv` rather
than `git mv`.

!!! note "Large and lots of new files"
    New files are read every time the view refreshes, so there are limits. A single new
    file over 1 MB, such as a compiled binary, a database or a download, is listed
    without its lines, and does not count against the others. Beyond that, more than
    2,000 new files, or more than 32 MB between them, and they are all listed without
    their lines, with a note saying so. That is usually a build directory, a virtual
    environment or a download that is not in `.gitignore`; ignoring it brings the lines
    back for everything else. Files git already tracks are always diffed.

## Against the base, not against now

Moonphase compares against the merge base — where your branch and `main` last agreed —
rather than against `main` as it is today.

Work someone else landed while your agent was running is not your session's doing, and
attributing it would make every review noisy in exactly the situation where several
people share a project.

## Large changes

The patch is capped. A runaway refactor cannot push megabytes down to a phone, and when
the cap is hit the view says so rather than quietly showing you a fraction:

> The patch was cut short — this is a large change. Open the session to see all of it.

The file list and the counts are always complete; only the patch body is bounded. What
fits is chosen so the part most worth reading comes first: edits to files that already
existed, then new files, then the old contents of deleted ones. A lockfile that
`npm install` just wrote cannot crowd out the one-line fix in `src/`. A file the patch
did not reach says so when you open it, rather than claiming it has no diff.

## Refreshing

The view refreshes every 15 seconds while it is on screen. When nothing has changed
since the last refresh, the server says so in a few bytes instead of sending the same
patch again, so leaving it open on a phone while the agent sits idle costs next to no
data. Like every list in the app, it stops refreshing while the app is in the background
or the tab is hidden, and refreshes once as soon as you come back.

## Not a git repository

A scratch project with no repository is a normal state, not an error. The view says so
and stops, rather than showing an empty diff that looks like nothing happened.
