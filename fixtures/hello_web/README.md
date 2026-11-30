# hello_web (J3 fixture)

J3 (ADR 0154 § 5, § 6; BT-5317) overlays `src/` onto a fresh `beamtalk new hello_web --app`
scaffold after `beamtalk deps add buccaneer`:

- `HelloWeb serve` starts a Buccaneer server (`start:handler:`) on `$PORT` (4000 when
  unset) that answers every request `200 hello from beamtalk`;
- `HelloWebServer` is the actor that owns it;
- `HelloWebAppSup` replaces the scaffold's empty supervisor of the same name, the one
  `beamtalk.toml`'s `[application] supervisor` names, so `beamtalk run .` starts the server.

The sources are fmt- and lint-clean; J3 checks that against the toolchain under test.
