# Security policy

## Supported versions

Only the latest published minor version of `symmetria` and `symmetria-kit`
receives security fixes.

## Reporting a vulnerability

Report security problems privately through
[GitHub Security](https://github.com/nokturnal3301/symmetria/security/advisories/new)
or [email the maintainer](mailto:demidoff.mikhail@gmail.com). Please keep
details out of public issues and pull requests.

Include the affected package and version, runtime, PostgreSQL version and
adapter, a minimal reproduction with sample data, and what someone could read or
change. Remove connection strings, profiler tokens and real parameter values
from logs and screenshots.

You will get an acknowledgement within a few days. Confirmed problems are fixed
in a patch release and described in the [changelog](CHANGELOG.md) once the fix
is published.

## Scope notes

- The runtime quotes identifiers and binds ordinary query inputs as parameters.
  In a [tagged SQL template](docs/reference.md#raw-sql-expressions), scalar
  values become parameters. Column handles and SQL expressions become SQL. Keep
  the template text under application control. Fixed limits and offsets are
  validated integers that can appear directly in the SQL.
- The profiler HTTP listener binds to loopback only, checks `Host`, `Origin` and
  `Sec-Fetch-Site`, and requires the per-server token for every request. It
  still exposes SQL text and bound parameters to anything that holds the token,
  so treat the token like a credential and keep the listener out of production
  builds.
- Migration [verification](docs/reference.md#disposable-database-verification)
  creates and drops databases on the server given by `--verify-url`. Use a
  dedicated test server and a verification role with `CREATEDB`.
