# Security

pgtr is a local development tool. Its security model is in
[How it works](docs/how-it-works.md#security-model): databases and the browser view listen on
`127.0.0.1` only, databases use trust authentication, and the browser view's API needs a per-start
token and its own Host/Origin.

Out of scope: anything that needs local access to your user account already (that access can read
`~/.pgtr` directly), and the trust authentication of the databases, which is by design.

## Reporting a vulnerability

Please don't open a public issue. Report it privately through the repository's **Security →
Report a vulnerability** (GitHub private vulnerability reporting), with steps to reproduce. You'll
get a reply within a week.
