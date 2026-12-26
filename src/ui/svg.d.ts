/** An SVG file, as a data URL (scripts/build.mjs). */
declare module "*.svg" {
  const url: string;
  export default url;
}
