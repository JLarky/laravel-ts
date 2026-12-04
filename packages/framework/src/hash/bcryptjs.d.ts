/** bcryptjs is CommonJS and ships no types. The import is the package's `module.exports`. */
declare module "bcryptjs" {
  interface Bcrypt {
    hash(password: string, rounds: number, callback: (error: Error | undefined, hash: string) => void): void;
    compare(password: string, hash: string, callback: (error: Error | undefined, matches: boolean) => void): void;
  }

  const bcrypt: Bcrypt;
  export default bcrypt;
}
