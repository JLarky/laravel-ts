// Policies from `laravel-rust-0.1.4/tests/authorization.rs`.
// Inertia and the validation macros are not part of this port: handlers call `authorize` first.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ability,
  Access,
  actingAs,
  Auth,
  authenticated,
  Gate,
  guestAbility,
  UnauthenticatedError,
  withBefore,
  type Authenticatable,
  type UserProvider,
  type UserType,
} from "../src/auth/index.ts";
import { Application } from "../src/foundation/index.ts";
import { HttpError } from "../src/http/index.ts";
import { InvalidInput, InvalidInputError } from "../src/validation/errors.ts";
import { requestInput } from "../src/validation/request.ts";
import { send, withSession } from "./session-support.ts";

interface User extends Authenticatable {
  id: number;
  isAdmin: boolean;
}

function account(id: number): User {
  return {
    id,
    isAdmin: id === 9,
    authId: () => id,
    authPassword: () => undefined,
    rememberToken: () => undefined,
  };
}

const Users: UserType<User> = { name: "User" };

const provider: UserProvider<User> = {
  find: (id) => Promise.resolve(account(Number(id))),
  findForLogin: () => Promise.resolve(undefined),
  updatePassword: () => Promise.resolve(),
  updateRememberToken: () => Promise.resolve(),
};

interface Post {
  id: number;
  userId: number;
  published: boolean;
}

interface Category {
  locked: boolean;
}

let finds = 0;

const posts = {
  resolveRouteBinding(value: string): Promise<Post | null> {
    const id = Number(value);
    if (!Number.isInteger(id) || String(id) !== value) return Promise.resolve(null);
    finds += 1;
    if (id < 1 || id > 2) return Promise.resolve(null);
    return Promise.resolve({ id, userId: id, published: id === 2 });
  },
};

const categories = {
  resolveRouteBinding(slug: string): Promise<Category | null> {
    return Promise.resolve({ locked: slug === "news" });
  },
};

const view = guestAbility<User, [Post]>("view", (user, post) => post.published || (user !== undefined && user.id === post.userId));
const update = ability<User, [Post]>("update", (user, post) => (
  user.id === post.userId ? Access.allow() : Access.deny("You do not own this post.")
));
const remove = ability<User, [Post]>("delete", (user, post) => (
  user.id === post.userId ? Access.allow() : Access.denyAsNotFound()
));
const moveTo = ability<User, [Post, Category]>("move_to", (user, post, category) => user.id === post.userId && !category.locked);

withBefore((user: User) => (user.isAdmin ? true : undefined), { view, update, remove, moveTo });

function app() {
  finds = 0;
  return Application.configure()
    .withConfig((config) => ({ ...withSession(config, { driver: "cookie" }), env: "testing", url: "http://localhost" }))
    .withAuth((auth) => {
      auth.session(Users, provider);
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/posts/{post}", async (params) => {
          const post = params.post as unknown as Post;
          await (await Auth.of(Users)).authorize(view, post);
          return new Response(`Post ${post.id}`);
        }).bind("post", posts);

        route.put("/posts/{post}", async (params, request) => {
          // Binding cancels the body before the handler, so the post is loaded here. One lookup
          // is shared with authorize because the handler passes that object in.
          const post = await posts.resolveRouteBinding(String(params.post));
          if (post === null) throw new HttpError(404);
          await (await Auth.of(Users)).authorize(update, post);
          const input = await requestInput(request);
          const title = typeof input.title === "string" ? input.title : "";
          if (title === "") {
            throw new InvalidInputError(new InvalidInput().with("title", "The title field is required."));
          }
          return new Response(`Post ${post.id} is now ${title}`);
        });

        route.delete("/posts/{post}", async (params) => {
          const post = params.post as unknown as Post;
          await (await Auth.of(Users)).authorize(remove, post);
          return new Response(`Deleted post ${post.id}`);
        }).bind("post", posts);

        route.put("/posts/{post}/categories/{category}", async (params) => {
          const post = params.post as unknown as Post;
          const category = params.category as unknown as Category;
          await (await Auth.of(Users)).authorize(moveTo, post, category);
          return new Response("Moved");
        }).bind("post", posts).bind("category", categories);

        route.put("/name", async (_params, request) => {
          if (!(await authenticated())) throw new UnauthenticatedError();
          const input = await requestInput(request);
          const name = typeof input.name === "string" ? input.name : "";
          if (name === "") {
            throw new InvalidInputError(new InvalidInput().with("name", "The name field is required."));
          }
          return new Response(`Renamed to ${name}`);
        });
      });
    })
    .create();
}

const jsonHeaders = { accept: "application/json", "content-type": "application/json" };

test("a policy allows the owner, hides a post from someone else, and lets an admin through", async () => {
  const application = app();

  const owner = await send(application, "/posts/1", { method: "DELETE" });
  const asOwner = await actingAs(Users, account(1), () => send(application, "/posts/1", { method: "DELETE" }));
  assert.equal(asOwner.status, 200);
  assert.equal(await asOwner.text(), "Deleted post 1");

  const other = await actingAs(Users, account(2), () => send(application, "/posts/1", { method: "DELETE" }));
  assert.equal(other.status, 404);

  const admin = await actingAs(Users, account(9), () => send(application, "/posts/1", { method: "DELETE" }));
  assert.equal(admin.status, 200);

  const missing = await actingAs(Users, account(1), () => send(application, "/posts/3", { method: "DELETE" }));
  assert.equal(missing.status, 404);
  const textId = await actingAs(Users, account(1), () => send(application, "/posts/first", { method: "DELETE" }));
  assert.equal(textId.status, 404);
  void owner;
});

test("a guest can view a published post and is denied an unpublished one", async () => {
  const application = app();

  const published = await send(application, "/posts/2");
  assert.equal(published.status, 200);
  assert.equal(await published.text(), "Post 2");

  const hidden = await send(application, "/posts/1", { headers: { accept: "application/json" } });
  assert.equal(hidden.status, 403);
  assert.equal((await hidden.json()).message, "This action is unauthorized.");

  const owner = await actingAs(Users, account(1), () => send(application, "/posts/1"));
  assert.equal(owner.status, 200);
});

test("authorization runs before validation and shares the binding's lookup", async () => {
  const application = app();
  const put = (path: string, title: string, who?: User) => {
    const run = () => send(application, path, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ title }),
    });
    return who === undefined ? run() : actingAs(Users, who, run);
  };

  const stranger = await put("/posts/1", "", account(2));
  assert.equal(stranger.status, 403);
  assert.equal((await stranger.json()).message, "You do not own this post.");

  const guest = await put("/posts/1", "Hello");
  assert.equal(guest.status, 403);
  assert.equal((await guest.json()).message, "This action is unauthorized.");

  const empty = await put("/posts/1", "", account(1));
  assert.equal(empty.status, 422);
  assert.match(await empty.text(), /title/);

  const before = finds;
  const saved = await put("/posts/1", "Hello", account(1));
  assert.equal(saved.status, 200);
  assert.equal(await saved.text(), "Post 1 is now Hello");
  assert.equal(finds - before, 1);

  const missing = await put("/posts/3", "Hello", account(1));
  assert.equal(missing.status, 404);
});

test("move_to sees the post and the category, and an admin's before hook allows a locked one", async () => {
  const application = app();
  const move = (path: string, who: User) => actingAs(Users, who, () => send(application, path, { method: "PUT" }));

  assert.equal((await move("/posts/1/categories/rust", account(1))).status, 200);
  assert.equal(await (await move("/posts/1/categories/rust", account(1))).text(), "Moved");
  assert.equal((await move("/posts/1/categories/news", account(1))).status, 403);
  assert.equal((await move("/posts/1/categories/news", account(9))).status, 200);
});

test("an authenticated form rejects a guest before it validates", async () => {
  const application = app();
  const rename = (name: string, who?: User) => {
    const run = () => send(application, "/name", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ name }),
    });
    return who === undefined ? run() : actingAs(Users, who, run);
  };

  const guest = await rename("");
  assert.equal(guest.status, 401);
  assert.equal((await guest.json()).message, "Unauthenticated.");

  const empty = await rename("", account(2));
  assert.equal(empty.status, 422);

  const named = await rename("Taylor", account(2));
  assert.equal(named.status, 200);
  assert.equal(await named.text(), "Renamed to Taylor");
});

test("a type that is not a user checks its own policy", async () => {
  interface Team {
    projects: number;
    planLimit: number;
  }
  const unlimitedLimit = Number.MAX_SAFE_INTEGER;
  const create = ability<Team>("create", (team) => team.projects < team.planLimit);
  const move = ability<Team>("move", () => false);
  const transfer = ability<Team, [number, Team]>("transfer", (team, count, to) => (
    team.projects >= count && to.projects + count <= to.planLimit
  ));
  withBefore(
    (team: Team, name: string) => ((name === "create" || name === "move") && team.planLimit === unlimitedLimit ? true : undefined),
    { create, move, transfer },
  );

  const full: Team = { projects: 3, planLimit: 3 };
  const unlimited: Team = { projects: 3, planLimit: unlimitedLimit };
  assert.equal(await Gate.allows(full, create), false);
  assert.equal(await Gate.allows(unlimited, create), true);
  assert.equal(await Gate.denies(full, move), true);
  assert.equal(await Gate.allows(unlimited, move), true);
  assert.equal(await Gate.allows(full, transfer, 2, unlimited), true);
  assert.equal(await Gate.allows(unlimited, transfer, 1, full), false);
  await assert.rejects(() => Gate.authorize(full, create), (error: unknown) => error instanceof HttpError && error.status === 403);
  assert.equal(full.projects < full.planLimit, false);
  assert.equal(unlimited.projects < unlimited.planLimit, true);
});
