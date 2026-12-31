// The SDK sources are type-checked together here, but they expect different TypeScript libs.
// The Anthropic SDK needs this name; the OpenAI SDK breaks if it is on globalThis, which `const` avoids.
declare const FinalizationRegistry: new <T>(cleanup: (held: T) => void) => {
  register(target: object, held: T, token?: object): void;
  unregister(token: object): boolean;
};
