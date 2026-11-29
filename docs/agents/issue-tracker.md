# Issue tracker: GitHub

Use `gh` against `markdlabrecque/pi-subagents`. Confirm the target with
`gh repo view --json nameWithOwner` before the first write in a session.

- Fetch tickets with `gh issue view <number> --json number,title,body,labels,comments`.
- List tickets with `gh issue list`, filtering by state and label as needed.
- Publish tickets and specs with `gh issue create`. Use a heredoc for multiline bodies.
- Use `gh issue edit` for labels and assignees. Post the rationale with
  `gh issue comment` before closing a ticket with `gh issue close`.
- Use native GitHub sub-issues and issue dependencies for parent and blocker
  relationships. If unavailable, put `Part of #<parent>` or
  `Blocked by: #<number>` in the child issue body. A ticket is unblocked once
  all its blockers are closed.

**PRs as a request surface: no.**

## Wayfinding

Use a `wayfinder:map` issue for the map and link its tickets as sub-issues.
Pick the first open, unassigned, unblocked ticket in map order. Assign it to
yourself before working on it. When resolved, comment, close it, and append
a short decision and link to the map.
