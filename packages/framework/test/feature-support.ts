/**
 * Shared flags and helpers for the feature tests ported from
 * `laravel-rust-0.1.4/tests/feature.rs`.
 */

import { Application } from "../src/foundation/index.ts";
import { addContextValue, getContextValue } from "../src/foundation/context.ts";
import { HttpError } from "../src/http/index.ts";
import {
  Features,
  Global,
  RequireFeature,
  ScopeKey,
  actingAs,
  authenticatableKey,
  flag,
  guest,
  type HasFeatures,
} from "../src/feature/index.ts";

export class Resolutions {
  count = 0;
  next(): number {
    this.count += 1;
    return this.count;
  }
}

export class PlansBuilt {
  count = 0;
}

export class Plans {
  readonly enterprise: number[];
  constructor(enterprise: number[]) {
    this.enterprise = enterprise;
  }
}

export class Directory {}

export class Flags {
  readonly readOnly: boolean;
  constructor(readOnly: boolean) {
    this.readOnly = readOnly;
  }
}

export class Billing {}

export class Member {
  static readonly scopeName = "core::feature::Member";
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
  featureKey() {
    return ScopeKey.new("members", this.id);
  }
  features(): Features<Member> {
    return new Features(this, Member);
  }
}

export class Team {
  static readonly scopeName = "core::feature::Team";
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
  featureKey() {
    return ScopeKey.new("teams", this.id);
  }
  features(): Features<Team> {
    return new Features(this, Team);
  }
}

export class Organization {
  static readonly scopeName = "core::feature::Organization";
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
  featureKey() {
    return ScopeKey.new("organizations", this.id);
  }
  features(): Features<Organization> {
    return new Features(this, Organization);
  }
}

export class Customer {
  readonly id: number;
  constructor(id: number) {
    this.id = id;
  }
  featureKey() {
    return authenticatableKey("Customer", this.id);
  }
  features(): Features<Customer> {
    return new Features(this, Customer);
  }
}

export function customer(id: number): Customer {
  return new Customer(id);
}

async function resolution(): Promise<number> {
  const { Context } = await import("../src/foundation/context.ts");
  const resolutions = await Context.expect("feature tests").services().resolve(Resolutions);
  return resolutions.next();
}

export const ButtonColor = {
  BlueSapphire: "blue-sapphire",
  SeafoamGreen: "seafoam-green",
  TartOrange: "tart-orange",
} as const;
export type ButtonColor = (typeof ButtonColor)[keyof typeof ButtonColor];

function decodeButton(value: unknown): ButtonColor | undefined {
  if (value === ButtonColor.BlueSapphire || value === ButtonColor.SeafoamGreen || value === ButtonColor.TartOrange) {
    return value;
  }
  return undefined;
}

export const newApi = flag("new_api", {
  scope: Member,
  resolve: async (member) => {
    await resolution();
    return member!.id % 2 === 0;
  },
});

export const holidayBanner = flag("holiday_banner", {
  scope: Member,
  guest: true,
  resolve: async (member) => {
    await resolution();
    return member === undefined;
  },
});

export const maintenanceBanner = flag("maintenance_banner", {
  resolve: async () => {
    await resolution();
    return true;
  },
});

export const announcement = flag("announcement", {
  rich: true,
  resolve: () => undefined as string | undefined,
});

export const uploadLimit = flag("upload-limit", {
  rich: true,
  inject: [Flags],
  resolve: (_scope, flags) => ((flags as Flags).readOnly ? 25 : undefined),
});

export const purchaseButton = flag("purchase-button", {
  scope: Member,
  rich: true,
  decode: decodeButton,
  resolve: async (member) => {
    await resolution();
    return member!.id === 7 ? undefined : ButtonColor.SeafoamGreen;
  },
});

export const newCheckout = flag("new_checkout", {
  scope: Member,
  before: (member) => {
    const paused = getContextValue<boolean>("checkout-paused");
    if (paused !== true) return undefined;
    return member!.id === 1;
  },
  resolve: () => true,
});

export const billingV2 = flag("billing_v2", {
  scope: Team,
  resolve: (team) => team!.id === 1,
});

export const enterpriseBilling = flag("enterprise_billing", {
  scope: Organization,
  inject: [Plans],
  resolve: (organization, plans) => (plans as Plans).enterprise.includes(organization!.id),
});

export const singleSignOn = flag("single_sign_on", {
  scope: Organization,
  inject: [Directory],
  resolve: () => true,
});

export const readOnly = flag("read_only", {
  inject: [Flags],
  resolve: (_scope, flags) => (flags as Flags).readOnly,
});

export const ticket = flag("ticket", {
  scope: Member,
  rich: true,
  resolve: async () => {
    const number = await resolution();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return number;
  },
});

export const earlyAccess = flag("early_access", {
  scope: Customer,
  resolve: (customer) => customer!.id === 1,
});

export const welcomeTour = flag("welcome_tour", {
  scope: Customer,
  guest: true,
  resolve: (customer) => customer === undefined,
});

export const checkoutColor = flag("checkout-color", {
  scope: Customer,
  rich: true,
  decode: decodeButton,
  resolve: (customer) => (customer!.id === 1 ? ButtonColor.TartOrange : undefined),
});

export const billingPortal = flag("billing_portal", {
  scope: Organization,
  inject: [Billing],
  resolve: () => true,
});

export function configure() {
  return Application.configure()
    .forTesting()
    .withServices((services) => {
      services.instance(Resolutions, new Resolutions());
      services.instance(PlansBuilt, new PlansBuilt());
      services.transient(Plans, () => {
        services.built(PlansBuilt)!.count += 1;
        return new Plans([1]);
      });
      services.instance(Flags, new Flags(true));
    })
    .withRouting((routing) => {
      routing.api((route) => {
        route.get("/new-api", (_params, request) => showNewApi(request));
        route.put<{ member: string; name: string }>("/members/{member}/flags/{name}", (params, request) =>
          updateFlag(params, request),
        );
      });
      routing.routes((route) => {
        route.get("/early-access", showEarlyAccess);
        route
          .get("/servers", servers)
          .middleware(new RequireFeature(earlyAccess))
          .middleware(new RequireFeature(maintenanceBanner));
        route.get("/tour", servers).middleware(new RequireFeature(welcomeTour));
        route.post("/early", servers).middleware(
          new RequireFeature(earlyAccess).otherwise(async (state) => {
            const { Context } = await import("../src/foundation/context.ts");
            const plans = await Context.expect("feature tests").services().resolve(Plans);
            const plan = state.fetch.headers.get("x-plan") ?? "none";
            return new Response(`upgrade from ${plan}, ${plans.enterprise.length} plans`, { status: 402 });
          }),
        );
      });
    });
}

export function app(): Application {
  return configure().create();
}

async function showNewApi(request: Request): Promise<Response> {
  const header = request.headers.get("x-member");
  const id = header === null ? undefined : Number(header);
  const features = id !== undefined && Number.isFinite(id) ? new Member(id).features() : guest(Member);
  return new Response(String(await features.active(newApi)));
}

async function showEarlyAccess(): Promise<Response> {
  const user = (await import("../src/feature/index.ts")).currentUser<Customer>();
  if (user === undefined) throw new HttpError(401);
  return new Response(String(await user.features().active(earlyAccess)));
}

function servers(): Response {
  return new Response("servers");
}

async function updateFlag(params: { member: string; name: string }, request: Request): Promise<Response> {
  const { find } = await import("../src/feature/index.ts");
  const member = new Member(Number(params.member));
  const found = find(params.name);
  if (found === undefined) throw new HttpError(404);
  const change = (await request.json()) as { value?: unknown };
  if (change.value === undefined || change.value === null) {
    await member.features().deactivate(found);
  } else {
    await member.features().activateWith(found, change.value);
  }
  return new Response(null, { status: 204 });
}

export async function resolutions(application: Application): Promise<number> {
  return (await application.resolve(Resolutions)).count;
}

export async function request(
  application: Application,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    json?: unknown;
    user?: HasFeatures;
  } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  let body: string | undefined;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  const incoming = new Request(`http://localhost${path}`, {
    method: init.method ?? "GET",
    headers,
    body,
  });
  const run = () => application.handle(incoming);
  return init.user === undefined ? run() : actingAs(init.user, run);
}

export async function text(response: Promise<Response> | Response): Promise<string> {
  return (await response).text();
}

export { addContextValue, Global };
