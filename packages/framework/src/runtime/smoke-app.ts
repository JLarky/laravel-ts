// Copied alongside the app by smoke.sh. Resolve these imports there.
const models = "./models/index.ts";
const main = "./main.ts";
const { Chirp } = await import(models);

Object.defineProperty(Chirp, "resolveRouteBinding", {
  value: async (value: string) => {
    if (value !== "1") return null;
    const chirp = Object.create(Chirp.prototype);
    Object.defineProperties(chirp, {
      load: { value: async () => {} },
      toJSON: { value: () => ({ id: 1, text: "smoke chirp" }) },
    });
    return chirp;
  },
});

await import(main);
