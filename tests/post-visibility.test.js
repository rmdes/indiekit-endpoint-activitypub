/**
 * What gets saved on a post is Indiekit's vocabulary (public, unlisted,
 * private), not ActivityPub's. The site's theme and the other plugins read it:
 * a value they do not know, such as "followers", makes a followers-only post
 * show up in the public lists of the website.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";

import request from "supertest";

import { withMongo } from "./helpers/mongo.js";
import { makeMastodonApp, BEARER } from "./helpers/mastodon-app.js";
import { seed } from "./helpers/fixtures.js";

let mongo;

before(async () => {
  mongo = await withMongo();
});

after(async () => {
  await mongo?.stop();
});

beforeEach(async () => {
  await mongo.reset();
  await seed(mongo.collections);
});

/** Post from a Mastodon client; returns the response and what was saved. */
async function post(visibility) {
  const saved = [];
  const app = makeMastodonApp(mongo.collections, {
    postStore: {
      async create(application, publication, jf2) {
        saved.push(jf2);
        return { properties: { ...jf2, url: "https://local.example/notes/1" } };
      },
    },
  });
  const response = await request(app)
    .post("/api/v1/statuses")
    .set("Authorization", BEARER)
    .send({ status: "hello", visibility });
  return { response, saved };
}

describe("POST /api/v1/statuses visibility", () => {
  it("saves a followers-only post as private, and says so to the client", async () => {
    const { response, saved } = await post("private");
    assert.equal(response.status, 200);
    assert.equal(saved[0].visibility, "private");
    assert.equal(response.body.visibility, "private");
  });

  it("saves unlisted as unlisted, and leaves public unset", async () => {
    assert.equal((await post("unlisted")).saved[0].visibility, "unlisted");
    assert.equal((await post("public")).saved[0].visibility, undefined);
  });

  it("still refuses direct messages, without saving anything", async () => {
    const { response, saved } = await post("direct");
    assert.equal(response.status, 422);
    assert.deepEqual(saved, []);
  });
});

it("the compose form offers only Indiekit's values", () => {
  const form = readFileSync(new URL("../views/activitypub-compose.njk", import.meta.url), "utf8");
  const values = [...form.matchAll(/name="visibility" value="(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual(values, ["public", "unlisted", "private"]);
});
