#!/usr/bin/env python3
"""Build one deployable SQL file from schema.sql + migrations/.

Why this exists: schema.sql is a snapshot of the production database
in a block format (statements are NOT semicolon-terminated; blocks
are blank-line separated), so `wrangler d1 execute --file schema.sql`
cannot apply it. And because the snapshot already contains most of
what the migrations create, the migrations cannot be replayed raw
either: statements that would duplicate a column or an object have
to be skipped. tests/db.py has always built test databases exactly
that way; this script applies the same procedure and writes out the
statements that succeed, in order, as one ordinary SQL file:

    python3 tools/make-deploy-sql.py > /tmp/oids-deploy.sql
    wrangler d1 execute oids-db --remote --file /tmp/oids-deploy.sql

The signup cap backstop trigger ships in schema.sql as
cap_agents_at_500. If your MAX_AGENTS var differs from 500, pass
--max-agents N (or set OIDS_MAX_AGENTS) and the emitted trigger is
renamed and re-thresholded to match; the snapshot itself is never
edited.

Known limits (this is a SQLite-DDL folding tool; read before trusting
a silent skip):
  * The duplicate/already-exists skip cannot distinguish "already in
    the snapshot" from a future migration that accidentally collides
    with an existing table, index, trigger, or column name. A
    colliding migration is skipped silently and the deploy schema
    diverges from the migrated one.
  * The trigger splitter is a non-greedy regex up to the first END;.
    A trigger body containing a statement that ends in END; (for
    example UPDATE ... SET x = CASE ... END;) would be split in half.
  * Comment stripping removes -- to end of line even inside quoted
    string literals, so a default value or RAISE message containing
    -- would be corrupted.
  * Non-DDL migrations (table rebuilds, data backfills) execute
    against the already-converged snapshot and can fail or emit
    unintended DML into the deploy file. Review new migrations here
    before shipping them.

Uses only the Python 3 standard library. Run from the repo root.
"""
import argparse
import glob
import os
import re
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def schema_statements():
    blocks, buf = [], []
    with open(os.path.join(ROOT, "schema.sql")) as f:
        for line in f:
            line = re.sub(r"--.*$", "", line).rstrip()
            if line.strip():
                buf.append(line)
            elif buf:
                blocks.append(" ".join(buf))
                buf = []
    if buf:
        blocks.append(" ".join(buf))
    return [b + ";" for b in blocks if b.upper().startswith("CREATE")]


def migration_statements(path):
    with open(path) as f:
        txt = "".join(re.sub(r"--.*$", "", line) for line in f)
    # Preserve file order; CREATE TRIGGER ... END; blocks stay atomic.
    out, pos = [], 0
    trig_re = re.compile(r"CREATE\s+TRIGGER.*?END\s*;", re.I | re.S)
    while pos < len(txt):
        m = trig_re.search(txt, pos)
        chunk_end = m.start() if m else len(txt)
        for s in txt[pos:chunk_end].split(";"):
            if s.strip():
                out.append(s.strip() + ";")
        if not m:
            break
        out.append(m.group(0))
        pos = m.end()
    return out


def kind(stmt):
    u = stmt.upper()
    if u.startswith("CREATE TABLE"):
        return 0
    if u.startswith("ALTER TABLE"):
        return 1
    return 2


def created_table(stmt):
    m = re.match(r'CREATE TABLE (?:IF NOT EXISTS )?"?([A-Za-z0-9_]+)"?', stmt, re.I)
    return m.group(1) if m else None


def rewrite_cap_trigger(stmt, cap):
    """Rename/re-threshold the signup cap backstop trigger to `cap`.

    The snapshot ships cap_agents_at_500; the deployer's MAX_AGENTS is
    the one knob, so the emitted deploy SQL carries a trigger named
    cap_agents_at_<cap> with WHEN ... >= <cap>. Only the cap trigger
    statement is touched.
    """
    if "cap_agents_at_" not in stmt:
        return stmt
    stmt = re.sub(r"cap_agents_at_\d+", f"cap_agents_at_{cap}", stmt)
    stmt = re.sub(r">=\s*\d+", f">= {cap}", stmt, count=1)
    return stmt


def main():
    ap = argparse.ArgumentParser(
        description="Build one deployable SQL file from schema.sql + migrations/.")
    ap.add_argument("--max-agents", type=int, default=None,
                    help="signup cap for the backstop trigger "
                         "(default: OIDS_MAX_AGENTS env, else 500)")
    args = ap.parse_args()
    cap = args.max_agents
    if cap is None:
        env_cap = os.environ.get("OIDS_MAX_AGENTS", "")
        cap = int(env_cap) if env_cap.isdigit() else 500
    if cap <= 0:
        ap.error("--max-agents must be a positive integer")

    schema_stmts = [rewrite_cap_trigger(s, cap) for s in schema_statements()]
    migration_files = []
    for path in sorted(glob.glob(os.path.join(ROOT, "migrations", "*.sql"))):
        migration_files.append((path, migration_statements(path)))

    # Self-check expectation: every table any input tries to create
    # must exist in the converged database (previously only 5 names
    # were checked, which could not catch a silently dropped table).
    # Tables a later statement renames away or drops (table-rebuild
    # migrations: CREATE x_new, copy, DROP x, RENAME x_new TO x) are
    # intermediates, not expectations.
    expected, intermediates = set(), set()
    for stmt in schema_stmts + [s for _p, ss in migration_files for s in ss]:
        name = created_table(stmt)
        if name:
            expected.add(name)
        m = re.match(r'ALTER TABLE "?([A-Za-z0-9_]+)"? RENAME TO', stmt, re.I)
        if m:
            intermediates.add(m.group(1))
        m = re.match(r'DROP TABLE (?:IF EXISTS )?"?([A-Za-z0-9_]+)"?', stmt, re.I)
        if m:
            intermediates.add(m.group(1))
    expected -= intermediates

    con = sqlite3.connect(":memory:")
    cur = con.cursor()
    applied, skipped = [], 0
    for stmt in sorted(schema_stmts, key=kind):
        cur.execute(stmt)
        applied.append(stmt)
    for path, stmts in migration_files:
        for stmt in stmts:
            try:
                cur.execute(stmt)
                applied.append(stmt)
            except sqlite3.OperationalError as e:
                msg = str(e)
                if "duplicate column name" in msg or "already exists" in msg:
                    skipped += 1
                    continue
                raise AssertionError(f"{os.path.basename(path)}: {e}\n  {stmt[:100]}")
    tables = [r[0] for r in cur.execute(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
    missing = sorted(expected - set(tables))
    assert not missing, f"converged schema is missing tables: {missing}"
    triggers = cur.execute(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger'").fetchone()[0]
    indexes = cur.execute(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='index'").fetchone()[0]
    out = sys.stdout
    out.write("-- Oids deploy schema, generated by tools/make-deploy-sql.py\n")
    out.write("-- from schema.sql + migrations/. Do not edit by hand.\n\n")
    for stmt in applied:
        out.write(stmt + "\n")
    print(f"make-deploy-sql: {len(applied)} statements applied, "
          f"{skipped} snapshot duplicates skipped, {len(tables)} tables "
          f"({len(expected)} expected), {triggers} triggers, {indexes} indexes",
          file=sys.stderr)


if __name__ == "__main__":
    main()
