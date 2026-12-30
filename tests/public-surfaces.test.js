/**
 * What anyone can read without logging in. Only published, public posts may be
 * listed; unlisted ones can be fetched by whoever has the address; private,
 * direct, unknown-visibility and draft posts are never handed out.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import express from "express";
import request from "supertest";

import { setupFederation } from "../lib/federation-setup.js";
import { backfillTimeline } from "../lib/mastodon/backfill-timeline.js";
import { buildContentNegotiationRoutes } from "../lib/routes/public-routes.js";
import { seed, PROFILE } from "./helpers/fixtures.js";
import { BEARER, makeMastodonApp } from "./helpers/mastodon-app.js";
import { withMongo } from "./helpers/mongo.js";

const SITE = "https://local.example";
const KINDS = {
  plain: {},
  public: { visibility: "public" },
  unlisted: { visibility: "unlisted" },
  private: { visibility: "private" },
  direct: { visibility: "direct" },
  followers: { visibility: "followers" },
  draft: { "post-status": "draft" },
  deleted: { deleted: "2026-01-02T00:00:00.000Z" },
};
const LISTED = ["plain", "public"];
const READABLE = ["plain", "public", "unlisted"];

let mongo;
let federation;
const queue = new AbortController();

before(async () => {
  mongo = await withMongo();
  ({ federation } = setupFederation({
    collections: { ...mongo.collections, _publicationUrl: `${SITE}/` },
    mountPath: "/activitypub",
    handle: "rick",
    publicationUrl: `${SITE}/`,
    logLevel: "fatal",
    signal: queue.signal,
  }));
});

after(async () => {
  queue.abort();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongo.reset();
  await seed(mongo.collections);
  await mongo.collections.posts.insertMany(
    Object.entries(KINDS).map(([name, properties]) => ({
      properties: {
        url: `${SITE}/notes/${name}`,
        "post-type": "note",
        content: { text: `body-${name}`, html: `<p>body-${name}</p>` },
        published: "2026-01-01T00:00:00.000Z",
        ...properties,
      },
    })),
  );
});

/** Names of the posts whose body appears in a response. */
const found = (text) => Object.keys(KINDS).filter((name) => text.includes(`body-${name}<`));

async function fetchActivity(path) {
  const response = await federation.fetch(
    new Request(`${SITE}/activitypub${path}`, { headers: { Accept: "application/activity+json" } }),
    { contextData: undefined },
  );
  return { status: response.status, text: (await response.text()).replaceAll("\\u003c", "<") };
}

describe("ActivityPub", () => {
  it("the outbox lists and counts only public posts", async () => {
    assert.deepEqual(found((await fetchActivity("/users/rick/outbox?cursor=0")).text), LISTED);
    assert.equal(JSON.parse((await fetchActivity("/users/rick/outbox")).text).totalItems, LISTED.length);
  });

  it("single posts are served only when anyone may read them", async () => {
    const served = [];
    for (const name of Object.keys(KINDS)) {
      const { status } = await fetchActivity(`/objects/note/notes/${name}`);
      if (status === 200) served.push(name);
    }
    assert.deepEqual(served, READABLE);
  });

  it("pinned posts leave out what not everyone may read", async () => {
    await mongo.collections.ap_featured.deleteMany({});
    await mongo.collections.ap_featured.insertMany(
      Object.keys(KINDS).map((name) => ({ postUrl: `${SITE}/notes/${name}`, pinnedAt: "2026-01-01" })),
    );
    assert.deepEqual(found((await fetchActivity("/users/rick/featured")).text), READABLE);
  });

  it("the liked list leaves out private likes", async () => {
    await mongo.collections.posts.insertMany(["public", "private"].map((visibility) => ({
      properties: { "post-type": "like", "like-of": `https://remote.example/${visibility}`, visibility, published: "2026-01-01" },
    })));
    const { text } = await fetchActivity("/users/rick/liked?cursor=0");
    assert.match(text, /remote\.example\/public/);
    assert.doesNotMatch(text, /remote\.example\/private/);
  });
});

it("a post's own address answers ActivityPub only when anyone may read it", async () => {
  const app = express();
  app.locals.application = { collections: mongo.collectionMap };
  app.use(buildContentNegotiationRoutes({
    options: { mountPath: "/activitypub", actor: { handle: "rick" }, defaultVisibility: "public" },
    _publicationUrl: `${SITE}/`,
    _collections: mongo.collections,
    _getActorUrl: () => `${SITE}/activitypub/users/rick`,
  }));
  const served = [];
  for (const name of Object.keys(KINDS)) {
    const { status } = await request(app).get(`/notes/${name}`).set("Accept", "application/activity+json");
    if (status === 200) served.push(name);
  }
  assert.deepEqual(served, READABLE);
});

describe("Mastodon API", () => {
  it("the backfill keeps each post's visibility, and corrects rows it stamped public before", async () => {
    await mongo.collections.ap_timeline.insertOne({ uid: `${SITE}/notes/private`, url: `${SITE}/notes/private`, visibility: "public" });
    await backfillTimeline(mongo.collections);
    const rows = await mongo.collections.ap_timeline.find({ uid: { $regex: `^${SITE}/notes/(${Object.keys(KINDS).join("|")})$` } }).toArray();
    const saved = Object.fromEntries(rows.map((row) => [row.uid.split("/").pop(), row.visibility]));
    assert.deepEqual(saved, {
      plain: "public", public: "public", unlisted: "unlisted", private: "private", direct: "direct", followers: "private",
    });
  });

  it("an account's posts: only public ones without a token, followers-only ones with it", async () => {
    await backfillTimeline(mongo.collections);
    const app = makeMastodonApp(mongo.collections);
    const { body: account } = await request(app).get("/api/v1/accounts/verify_credentials").set("Authorization", BEARER);
    const path = `/api/v1/accounts/${account.id}/statuses?limit=40`;
    const names = ({ body }) => found(body.map((status) => status.content).join()).sort();
    assert.deepEqual(names(await request(app).get(path)), LISTED);
    assert.ok(names(await request(app).get(path).set("Authorization", BEARER)).includes("private"));
  });
});
