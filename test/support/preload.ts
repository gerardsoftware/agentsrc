import { afterAll } from "bun:test";

import { removeTempDirs } from "#test/support/temp.ts";

afterAll(removeTempDirs);
