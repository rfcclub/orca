# Releasing Orca

A release is a GitHub milestone, not an issue. The milestone says what goes into
the release, and closing it is the decision to release.

1. Create a milestone named after the next version, with a leading `v`:
   `v1.7.0-beta.3`, or `v1.7.0` for a stable release.
2. Put the issues and pull requests that belong in the release on that milestone.
   Move anything that will not make it to a later milestone.
3. On master, set `version` in `package.json` to the same version, without the `v`.
4. Close the milestone once it has no open issues or pull requests.

Closing the milestone runs the Release workflow (`.github/workflows/release.yml`). It
stops with an error, and releases nothing, when:

- the milestone title is not `v` plus the version in `package.json` on master,
- the milestone still has an open issue or pull request,
- a tag with that name already exists.

A milestone whose title is not a version (for example `forge prep`) is skipped
without error, so milestones can still be used for planning.

When the checks pass, the workflow builds and tests master, tags it with the
milestone title, and creates a GitHub Release whose notes list the milestone's
closed issues and pull requests. A version with a pre-release part (`-beta.3`) is
marked as a pre-release.

To rerun a release, for example after fixing a failed test on master, run the
Release workflow by hand and give it the milestone title.

Publishing to npm is still off. The step is in the workflow, commented out, and
stays that way until the owner decides to publish.
