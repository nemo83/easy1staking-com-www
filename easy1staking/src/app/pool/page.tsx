import { DelegatePanel } from "@/components/site/DelegatePanel";
import { PoolFacts } from "@/components/site/PoolFacts";
import { getPoolSnapshot } from "@/lib/site/pool-snapshot";
import type { Metadata } from "next";
import Link from "next/link";
import { easy1PoolId } from "@/lib/site/editorial";
import styles from "@/components/site/EditorialPages.module.css";

const description = "EASY1 stake pool facts with their observation time, and stake-only delegation to EASY1 from your Cardano wallet. Your voting delegation stays unchanged.";
export const metadata: Metadata = {
  title: "EASY1 stake pool", description, alternates: { canonical: "/pool" },
  openGraph: { title: "EASY1 stake pool | EASY1", description, url: "/pool", type: "website", images: [{ url: "/brand/assets/easy1-share-card-dark.png", width: 1200, height: 630, alt: "easy1staking — Connected Soft identity" }] },
};

export const dynamic = "force-dynamic";

export default async function PoolPage() {
  const pool = await getPoolSnapshot();
  return <main id="main-content" className="editorial" tabIndex={-1}>
    <DelegatePanel facts={<PoolFacts {...pool} />} />
    <section className={`wrap section ${styles.authored}`} aria-labelledby="pool-identity-title"><div className="eyebrow">The EASY1 pool</div><h2 id="pool-identity-title">One pool.<br /><em>Part of the story.</em></h2><div className={styles.poolIdentity}>EASY1 pool ID<code>{easy1PoolId}</code></div><p>This overview identifies the EASY1 pool. Pool figures are read-only observations, independent of wallet or delegation checks. The delegation flow independently checks current account and pool eligibility.</p><Link className="text-link" href="/about">The story behind EASY1 <span aria-hidden="true">↗</span></Link></section>
    <aside className={`wrap ${styles.quiet}`}><span>Explore the tools behind the EASY1 brand.</span><Link href="/#projects">See the projects <span aria-hidden="true">↗</span></Link></aside>
  </main>;
}
