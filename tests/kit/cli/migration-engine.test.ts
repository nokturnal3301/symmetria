import { expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  createProfiler,
  schema,
  table,
  int,
  text,
  index,
  operatorClass,
} from "../../../packages/runtime/src";
import {
  generateMigration,
  loadMigrations,
  recoverMigrationFiles,
  squashMigrations,
} from "../../../packages/kit/src";
import { checksumMatches } from "../../../packages/kit/src/migrations/files";
import {
  canonicalJSON,
  checksum,
} from "../../../packages/kit/src/migrations/snapshot";
import { profiledRequests } from "../../../packages/kit/src/cli/commands/profile";
import {
  formatExecution,
  formatHelp,
  formatSchema,
} from "../../../packages/kit/src/cli/ui/format";
import {
  closestName,
  commandHelp,
  FLAGS,
  help,
  parseCommandLine,
  resolveCommand,
  type Command,
} from "../../../packages/kit/src/cli/options";
import { withMigrationDirectory } from "../../support/directories";

const run = async (directory: string, ...argumentsList: string[]) => {
  const child = Bun.spawn(
    [
      process.execPath,
      resolve("packages/kit/src/cli/index.ts"),
      ...argumentsList,
    ],
    {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, DATABASE_URL: "", NO_COLOR: "1" },
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { stdout, stderr, exitCode };
};

/** A chain with a seed written into an --empty migration and an edited generated migration. */
const customChain = async (directory: string) => {
  await generateMigration({
    directory,
    name: "initial",
    snapshot: schema({ users: { id: int.auto, name: text } }).$snapshot(),
  });
  const seed = (await generateMigration({
    directory,
    name: "seed",
    empty: true,
  }))!;
  await writeFile(
    join(directory, seed.id, "up.sql"),
    "INSERT INTO users (name) VALUES ('admin');\n",
  );
  const note = (await generateMigration({
    directory,
    name: "note",
    snapshot: schema({
      users: { id: int.auto, name: text, note: text.nullable },
    }).$snapshot(),
  }))!;
  const up = join(directory, note.id, "up.sql");
  await writeFile(
    up,
    `${await readFile(up, "utf8")}UPDATE users SET note = 'imported';\n`,
  );
  // An untouched empty migration has nothing to lose.
  await generateMigration({ directory, name: "placeholder", empty: true });

  return { seed, note };
};

test("squash refuses to drop SQL that generate did not write unless allowed", () =>
  withMigrationDirectory(async (directory) => {
    const { seed, note } = await customChain(directory);
    const before = await readdir(directory);

    await expect(
      squashMigrations({ directory, name: "baseline" }),
    ).rejects.toThrow(`squash would drop SQL that generate did not write, so new installations would never run it:
  - ${seed.id}: SQL written into an empty migration
  - ${note.id}: up.sql edited after generation
Copy that SQL into a migration after the baseline (generate <name> --empty), or pass --allow-custom-sql (allowCustomSQL: true) to drop it.`);
    expect(await readdir(directory)).toEqual(before);

    // The CLI flag belongs to squash and confirms the loss.
    expect(
      await run(directory, "squash", "baseline", "--dir", "."),
    ).toMatchObject({ exitCode: 1 });
    expect(
      (await run(directory, "lint", "--allow-custom-sql", "--dir", ".")).stderr,
    ).toContain("--allow-custom-sql is a squash option");
    expect(
      await run(
        directory,
        "squash",
        "baseline",
        "--allow-custom-sql",
        "--dir",
        ".",
      ),
    ).toMatchObject({ exitCode: 0 });
    expect(
      (await loadMigrations(directory)).map((migration) => migration.id),
    ).toEqual(["000001_baseline"]);

    // A `-- symmetria: reviewed:` note written into a generated migration
    // is not SQL that a squash would lose: nothing has to be allowed.
    const noted = join(directory, "noted");

    for (const [name, columns] of [
      ["initial", { id: int.auto, name: text, legacy: text.nullable }],
      ["drop_legacy", { id: int.auto, name: text }],
    ] as const) {
      const migration = (await generateMigration({
        directory: noted,
        name,
        snapshot: schema({ users: columns }).$snapshot(),
        allowDestructive: true,
      }))!;
      const up = join(noted, migration.id, "up.sql");

      await writeFile(
        up,
        `-- symmetria: reviewed: legacy was never written\n${await readFile(up, "utf8")}`,
      );
    }

    expect(
      await squashMigrations({ directory: noted, name: "baseline" }),
    ).toMatchObject({ id: "000001_baseline" });
  }));

test("squash still finds hand-written SQL in empty migrations of older journals", () =>
  withMigrationDirectory(async (directory) => {
    const { seed } = await customChain(directory);
    // Journals written before generate recorded its SQL checksum.
    const path = join(directory, "meta", "migration.json");
    const journal = JSON.parse(await readFile(path, "utf8"));

    for (const manifest of journal.migrations) {
      delete manifest.generated;
    }

    await writeFile(path, JSON.stringify(journal));
    await expect(
      squashMigrations({ directory, name: "baseline" }),
    ).rejects.toThrow(`
  - ${seed.id}: SQL written into an empty migration
Copy`);
    expect(
      await squashMigrations({
        directory,
        name: "baseline",
        allowCustomSQL: true,
      }),
    ).toMatchObject({ id: "000001_baseline" });
  }));

test("checksums ignore CRLF line endings and still accept those recorded from CRLF files", () =>
  withMigrationDirectory(async (directory) => {
    const generated = (await generateMigration({
      directory,
      name: "initial",
      snapshot: schema({
        users: { id: int.auto, name: text, email: text.unique },
      }).$snapshot(),
    }))!;

    for (const file of ["up.sql", "down.sql"]) {
      const path = join(directory, generated.id, file);
      await writeFile(
        path,
        (await readFile(path, "utf8")).replaceAll("\n", "\r\n"),
      );
    }

    const [loaded] = await loadMigrations(directory);
    expect(loaded!.up).toContain("\r\n");
    expect(loaded!.checksum).toBe(generated.checksum);
    // A journal row written by a release that hashed the CRLF bytes still matches.
    const legacy = checksum(
      canonicalJSON({
        manifest: loaded!.manifest,
        up: loaded!.up,
        down: loaded!.down,
      }),
    );
    expect(checksumMatches(loaded!, legacy)).toBe(true);
    expect(checksumMatches(loaded!, "0".repeat(64))).toBe(false);
    // Squash compares the generated SQL the same way.
    await generateMigration({ directory, name: "empty", empty: true });
    expect(
      await squashMigrations({ directory, name: "baseline" }),
    ).not.toBeNull();
  }));

test("recover reports when nothing was left behind", () =>
  withMigrationDirectory(async (directory) => {
    expect(await recoverMigrationFiles(directory)).toBe(false);
    expect(await run(directory, "recover", "--dir", ".")).toMatchObject({
      exitCode: 0,
      stdout: "Nothing to recover: no generation lock was left behind.\n",
    });
    expect(
      (await run(directory, "recover", "--dir", ".", "--json")).stdout,
    ).toBe('{"recovered":false}\n');

    const lock = join(directory, ".symmetria-generate.lock");
    await mkdir(lock);
    await expect(recoverMigrationFiles(directory)).rejects.toThrow(
      `generation lock ${lock} has no readable owner.json`,
    );
  }));

test("recover removes what a generator left when it stopped before its first publication record", () =>
  withMigrationDirectory(async (directory) => {
    await generateMigration({
      directory,
      name: "initial",
      snapshot: schema({ users: { id: int.auto } }).$snapshot(),
    });
    const listing = (await readdir(directory)).sort();
    const lock = join(directory, ".symmetria-generate.lock");
    // The lock of a generator: the directory and the record of its process.
    const lockedBy = async (pid: number) => {
      await mkdir(lock, { recursive: true });
      await writeFile(
        join(lock, "owner.json"),
        JSON.stringify({ pid, host: hostname() }),
      );
    };
    // A staging directory as it is before the first record: the files to
    // publish, and a backup that holds nothing yet.
    const staging = async (name: string) => {
      await mkdir(join(directory, name, "staged", "meta"), { recursive: true });
      await mkdir(join(directory, name, "backup", "meta"), { recursive: true });
      await writeFile(
        join(directory, name, "staged", "meta", "snapshot.json"),
        "{}",
      );
    };
    // Nothing of a generator, whatever its name: a directory with something
    // else in it, and one whose name is not what a generator makes.
    await mkdir(join(directory, ".symmetria-shared"));
    await writeFile(join(directory, ".symmetria-shared", "todo.txt"), "keep");
    await mkdir(join(directory, ".symmetria-old"));

    // While the owner lives nothing is touched.
    await lockedBy(process.pid);
    await staging(".symmetria-AbCdEf");
    await expect(recoverMigrationFiles(directory)).rejects.toThrow(
      "owner is still running",
    );
    expect(await readdir(directory)).toContain(".symmetria-AbCdEf");

    // A process that has ended.
    const ended = Bun.spawn([process.execPath, "-e", ""]);
    await ended.exited;
    await lockedBy(ended.pid);
    expect(await run(directory, "recover", "--dir", ".")).toMatchObject({
      exitCode: 0,
      stdout: "Migration files recovered.\n",
    });
    expect((await readdir(directory)).sort()).toEqual([
      ".symmetria-old",
      ".symmetria-shared",
      ...listing,
    ]);
    expect(
      await readFile(join(directory, ".symmetria-shared", "todo.txt"), "utf8"),
    ).toBe("keep");

    // Files in backup/ that no record accounts for may be the only copy of
    // what an earlier generation moved: they stay, and the error names them.
    await lockedBy(ended.pid);
    await staging(".symmetria-GhIjKl");
    await writeFile(
      join(directory, ".symmetria-GhIjKl", "backup", "meta", "snapshot.json"),
      "{}",
    );
    await expect(recoverMigrationFiles(directory)).rejects.toThrow(
      `${join(directory, ".symmetria-GhIjKl")} holds files that an earlier interrupted generation moved out of the migrations directory (in backup/)`,
    );
    expect(await readdir(directory)).toContain(".symmetria-GhIjKl");
    expect(await readdir(directory)).toContain(".symmetria-generate.lock");
  }));

test("broken metadata errors name the file or folder", () =>
  withMigrationDirectory(async (directory) => {
    const first = (await generateMigration({
      directory,
      name: "initial",
      snapshot: schema({ users: { id: int.auto } }).$snapshot(),
    }))!;
    const snapshotPath = join(directory, "meta", "snapshot.json");
    const snapshot = await readFile(snapshotPath, "utf8");
    await writeFile(snapshotPath, snapshot.slice(0, 20));
    await expect(loadMigrations(directory)).rejects.toThrow(
      `${snapshotPath} is not valid JSON`,
    );
    await writeFile(snapshotPath, snapshot);

    await mkdir(join(directory, "000002_orphan"));
    await expect(loadMigrations(directory)).rejects.toThrow(
      `does not match the SQL directories in ${directory} (1 listed, 2 found; directories not in the journal: 000002_orphan)`,
    );
    await rm(join(directory, "000002_orphan"), { recursive: true });
    await rm(join(directory, first.id), { recursive: true });
    await expect(loadMigrations(directory)).rejects.toThrow(
      `missing directories: ${first.id}`,
    );
  }));

test("failures print JSON with --json and flags stay with their commands", () =>
  withMigrationDirectory(async (directory) => {
    // Without a config file the default ./migrations is the project.
    await mkdir(join(directory, "migrations"));
    const failed = await run(directory, "migrate", "--json");
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout)).toEqual({
      error: {
        message:
          "symmetria: no database: set databaseUrl in the config, DATABASE_URL or --database-url",
      },
    });
    expect(failed.stderr).toBe("");
    expect(
      (await run(directory, "lint", "--ignore-table", "x")).stderr,
    ).toContain("--ignore-table is a pull/drift/adopt/repair/verify option");
  }));

test("the plain schema listing shows index operator classes, INCLUDE and WHERE", () => {
  const model = schema({
    posts: table({ id: int.auto, title: text, slug: text }).indexes(
      (posts) => ({
        live: index(operatorClass(posts.title, "text_pattern_ops"))
          .include(posts.slug)
          .where(posts.slug.isNot("")),
      }),
    ),
  });
  expect(formatSchema(model.$snapshot())).toContain(
    `posts_live_idx  btree ("title" text_pattern_ops) INCLUDE ("slug") WHERE "slug" <> E''`,
  );
});

/**
 * Flags that the README and the reference do not list yet: they were added
 * in a round whose documentation pass comes after it. The pass that adds
 * them there empties this list; `--help` lists them already.
 */
const AWAITING_DOCS: readonly string[] = [];

test("--help, the README and the reference list every flag", async () => {
  const readme = await readFile(resolve("packages/kit/README.md"), "utf8");
  const reference = await readFile(resolve("docs/reference.md"), "utf8");

  for (const flag of Object.keys(FLAGS)) {
    expect(help).toContain(`--${flag}`);

    if (AWAITING_DOCS.includes(flag)) {
      continue;
    }

    expect(readme).toContain(`\`--${flag}`);
    expect(reference).toContain(`\`--${flag}`);
  }

  // A flag the documentation has caught up with leaves the list.
  for (const flag of AWAITING_DOCS) {
    expect(Object.keys(FLAGS)).toContain(flag);
    expect(
      readme.includes(`\`--${flag}`) && reference.includes(`\`--${flag}`),
    ).toBe(false);
  }
});

test("a command's own help shows its usage, its flags and an example; help <command> prints the same", () =>
  withMigrationDirectory(async (directory) => {
    const generate = await run(directory, "generate", "--help");

    expect(generate).toMatchObject({ exitCode: 0, stderr: "" });
    expect(generate.stdout.split("\n").slice(0, 3)).toEqual([
      "symmetria generate <name> [options]",
      "",
      "  Generate up.sql and down.sql, and update the snapshot",
    ]);
    // Its own flags, each on one line, without the commands' names.
    expect(generate.stdout).toContain(
      "  --empty                 Generate an empty, editable SQL migration\n",
    );
    expect(generate.stdout).toContain(
      "  --online                Concurrent indexes and phased validation (transaction none)\n",
    );
    expect(generate.stdout).toContain(
      "  Example\n  symmetria generate add_user_bio --rename users.name=full_name\n",
    );
    // Not the flags of other commands, nor those it does not read.
    for (const flag of ["--steps", "--plan", "--database-url", "--strict"]) {
      expect(generate.stdout).not.toContain(flag);
    }

    // The same text however it is asked for, a name given or not.
    for (const asked of [
      ["help", "generate"],
      ["generate", "-h"],
      ["generate", "add_bio", "--help"],
      ["--help", "generate"],
    ]) {
      expect(await run(directory, ...asked)).toEqual(generate);
    }

    const migrate = await run(directory, "migrate", "-h");

    expect(migrate.stdout).toStartWith("symmetria migrate [options]\n");
    expect(migrate.stdout).toContain("  --database-url <url>    ");
    expect(migrate.stdout).toContain("  --lock-timeout <ms>     ");
    expect(migrate.stdout).not.toContain("--allow-destructive");
    // A flag shared by commands says what it does for this one.
    expect((await run(directory, "discard", "--help")).stdout).toContain(
      "  --force                 Discard without a database, or with an edited up.sql\n",
    );

    // Without a command: the list of every command and flag, as before.
    for (const asked of [["help"], ["--help"], ["-h"], ["help", "--json"]]) {
      expect(await run(directory, ...asked)).toEqual({
        exitCode: 0,
        stdout: `${help}\n`,
        stderr: "",
      });
    }

    expect(help).toContain(
      "  help [command]          Show this list, or one command's options and an example\n",
    );

    const unknown = await run(directory, "help", "generat");

    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toBe(
      'symmetria: unknown command "generat"; did you mean "generate"? "symmetria help" lists the commands\n',
    );
  }));

test("a command's help lists exactly the flags the command line accepts for it", () => {
  const commands = [
    ...new Set(
      help
        .split("\n")
        .flatMap((line) => /^ {2}([a-z]+)[ \n]/.exec(line)?.[1] ?? []),
    ),
    "dashboard",
  ].filter((command) => command !== "help") as Command[];

  expect(commands).toHaveLength(21);

  for (const command of commands) {
    const text = commandHelp(command);
    const listed = new Set(
      [...text.matchAll(/^ {2}--([\w-]+)/gm)].map((match) => match[1]!),
    );

    for (const [flag, definition] of Object.entries(FLAGS)) {
      // What the command needs besides the flag under test.
      const required =
        command === "repair" && flag !== "action"
          ? ["000001_x", "--action", "retry"]
          : ["generate", "squash", "repair"].includes(command)
            ? ["name"]
            : [];
      const given =
        definition.type === "boolean"
          ? [`--${flag}`]
          : [
              `--${flag}`,
              flag === "transaction"
                ? "each"
                : flag === "action"
                  ? "retry"
                  : "value",
            ];
      const accepted = (() => {
        try {
          resolveCommand(
            parseCommandLine([command, ...required, ...given]),
            false,
          );

          return true;
        } catch {
          return false;
        }
      })();

      // A flag the help lists is accepted. One it leaves out is refused,
      // unless every command accepts it and this one does not read it.
      if (listed.has(flag)) {
        expect([command, flag, accepted]).toEqual([command, flag, true]);
      } else if (!accepted) {
        expect(text).not.toContain(`--${flag}`);
      }
    }
  }

  // --sql and --json exclude each other, so diff's help is checked by hand.
  expect(commandHelp("diff")).toContain("  --check ");
  expect(commandHelp("status")).not.toContain("--check");
});

test("a mistyped command or flag is answered with the one that was meant", () =>
  withMigrationDirectory(async (directory) => {
    const failure = async (...argumentsList: string[]) => {
      const result = await run(directory, ...argumentsList);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");

      return result.stderr.trimEnd();
    };

    expect(await failure("migrat")).toBe(
      'symmetria: unknown command "migrat"; did you mean "migrate"? "symmetria help" lists the commands',
    );
    expect(await failure("stauts")).toContain('did you mean "status"?');
    expect(await failure("frobnicate")).toBe(
      'symmetria: unknown command "frobnicate"; "symmetria help" lists the commands',
    );
    // Not Node's own text about positional arguments.
    expect(await failure("status", "--jsno")).toBe(
      "symmetria: unknown option --jsno; did you mean --json?",
    );
    expect(await failure("generate", "x", "--allow-destructiv")).toBe(
      "symmetria: unknown option --allow-destructiv; did you mean --allow-destructive?",
    );
    expect(await failure("generate", "x", "--frobnicate")).toBe(
      'symmetria: unknown option --frobnicate; "symmetria help generate" lists the options',
    );
    expect(await failure("-x")).toBe(
      'symmetria: unknown option -x; "symmetria help" lists the options',
    );
    expect(await failure("migrate", "--to")).toBe(
      "symmetria: --to needs a value",
    );
    expect(await failure("status", "--json=1")).toBe(
      "symmetria: --json takes no value",
    );
    // With --json the refusal is JSON, like any other failure.
    expect(
      JSON.parse((await run(directory, "status", "--jsno", "--json")).stdout),
    ).toEqual({
      error: {
        message: "symmetria: unknown option --jsno; did you mean --json?",
      },
    });
    // diff has its own flag for what --strict does elsewhere.
    expect(await failure("diff", "--strict")).toBe(
      "symmetria: --strict is a lint/drift option; diff --check exits with code 1 when the schema has changes no migration covers",
    );

    expect(closestName("rollbak", ["rollback", "recover"])).toBe("rollback");
    expect(closestName("re", ["repair", "recover"])).toBeUndefined();
    expect(closestName("xyz", ["migrate", "status"])).toBeUndefined();
  }));

test("help on a terminal colours a command's usage line, headings and example", () => {
  const strip = (text: string) => text.replace(/\u001b\[[\d;]*m/g, "");
  const coloured = formatHelp(commandHelp("generate"), true);

  expect(strip(coloured)).toContain(
    "  Usage  symmetria generate <name> [options]\n",
  );
  // Every line of the plain help is there, coloured or not.
  for (const line of commandHelp("generate").split("\n").slice(1)) {
    expect(strip(coloured)).toContain(line.trim());
  }

  expect(coloured).toMatch(/\u001b\[[\d;]*m {2}Options\u001b\[0m/);
  expect(formatHelp(commandHelp("generate"), false)).toContain(
    "  Usage  symmetria generate <name> [options]\n",
  );
});

test("counts in the execution summary read as one or many", () => {
  expect(formatExecution(["000001_initial"], "Applied", 12)).toContain(
    "  Applied 1 migration in 12 ms · Database is up to date.",
  );
  expect(formatExecution(["000002_b", "000001_a"], "Reverted", 12)).toContain(
    "  Reverted 2 migrations in 12 ms",
  );
});

test("--version and -v print the version of the installed package", () =>
  withMigrationDirectory(async (directory) => {
    const { version } = JSON.parse(
      await readFile(resolve("packages/kit/package.json"), "utf8"),
    );

    for (const flag of ["--version", "-v"]) {
      expect(await run(directory, flag)).toMatchObject({
        exitCode: 0,
        stdout: `${version}\n`,
        stderr: "",
      });
    }

    // Before any command runs, and as JSON when asked.
    expect(
      JSON.parse(
        (await run(directory, "migrate", "--version", "--json")).stdout,
      ),
    ).toEqual({ version });
  }));

test("profile without a terminal prints its requests as one JSON object", () =>
  withMigrationDirectory(async (directory) => {
    const profiler = createProfiler();
    const server = await profiler.serve({ port: 0 });

    try {
      const result = await run(
        directory,
        "profile",
        "--profile-url",
        String(server.url),
        "--profile-token",
        server.token,
        "--json",
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ requests: [] });
    } finally {
      await server.stop(true);
    }
  }));

test("profile without a terminal gives up on a profiler that does not answer, or stops part-way through its answer", async () => {
  // Accepts the request and says nothing.
  const silent = createServer(() => {});
  // Sends its headers and the start of the body, then nothing more.
  const stalled = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.write(
        'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n[{"id":1',
      ),
    );
  });

  try {
    for (const server of [silent, stalled]) {
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const { port } = server.address() as { port: number };
      const started = performance.now();

      await expect(
        profiledRequests(`http://127.0.0.1:${port}`, "token", 300),
      ).rejects.toThrow(
        `symmetria: the profiler at http://127.0.0.1:${port} did not answer within 300ms; check --profile-url and that the application called profiler.serve()`,
      );
      expect(performance.now() - started).toBeLessThan(3000);
    }
  } finally {
    silent.close();
    stalled.close();
  }
});
