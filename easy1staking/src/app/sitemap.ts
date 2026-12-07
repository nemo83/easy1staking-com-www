import type { MetadataRoute } from "next";
import { showWriting } from "@/lib/site/editorial";

export default function sitemap(): MetadataRoute.Sitemap {
  return ["/", "/about", ...(showWriting ? ["/blog"] : []), "/pool", "/projects/adawatch", "/projects/adamatic", "/projects/uplc-link", "/projects/cardano-dev-skills"]
    .map(path => ({ url: `https://www.easy1staking.com${path}` }));
}
