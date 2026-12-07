"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./EditorialPages.module.css";

const labels: Record<string, string> = { eternl: "Eternl", vespr: "VESPR", lace: "Lace", nami: "Nami", flint: "Flint", gero: "Gero", typhoncip30: "Typhon", nufi: "NuFi", yoroi: "Yoroi" };
function walletLabel(id: string): string { return Object.hasOwn(labels, id) ? labels[id] : id; }
function detectedWallets(): string[] {
  const found: string[] = [];
  try {
    const providers = (window as unknown as { cardano?: Record<string, { enable?: unknown }> }).cardano;
    for (const id of Object.keys(providers ?? {})) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) continue;
      try { if (typeof providers![id]?.enable === "function") found.push(id); } catch { /* One extension cannot hide its siblings. */ }
    }
  } catch { /* Discovery does not enable a wallet. */ }
  return found.sort();
}
export function WalletPicker({ open, onClose, onSelect, hintEligible, browseHref }: {
  open: boolean; onClose: () => void; onSelect: (id: string) => void; hintEligible: boolean; browseHref: string | null;
}) {
  const [wallets, setWallets] = useState<string[]>([]);
  const [emptyTicks, setEmptyTicks] = useState(0);
  const [mobile, setMobile] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null), selecting = useRef(false);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1050px) and (pointer: coarse)");
    const updateMobile = () => setMobile(media.matches);
    updateMobile(); media.addEventListener("change", updateMobile);
    let ticks = 0;
    const detect = (tick: boolean) => {
      const next = detectedWallets();
      ticks = next.length ? 0 : ticks + (tick ? 1 : 0);
      setWallets(current => current.length === next.length && current.every((id, index) => id === next[index]) ? current : next);
      setEmptyTicks(ticks);
    };
    detect(false); const timer = window.setInterval(() => detect(true), 2000);
    return () => { window.clearInterval(timer); media.removeEventListener("change", updateMobile); };
  }, []);
  useEffect(() => {
    if (!open) return;
    const modal = dialog.current, opener = document.activeElement;
    selecting.current = false;
    modal?.showModal();
    return () => {
      modal?.close();
      const lost = document.activeElement === null || document.activeElement === document.body || !!modal?.contains(document.activeElement);
      if (lost && opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [open]);
  return <>
    {hintEligible && mobile && wallets.length === 0 && emptyTicks >= 2 && <details data-wallet-hint className={styles.walletHint}>
      <summary>Using a wallet on your phone?</summary>
      <p>No compatible wallet is detected yet. Open this page in your wallet’s browser, or enable a compatible extension and return here.</p>
      {browseHref && <a className="text-link" href={browseHref}>Open this page in a compatible wallet browser</a>}
    </details>}
    {open && <dialog ref={dialog} className={styles.walletPicker} aria-labelledby="wallet-picker-title" onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => {
        if (event.key !== "Tab") return;
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])");
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}>
      <h2 id="wallet-picker-title">Choose a wallet</h2>
      <p>Select a wallet to request a connection. Connecting does not sign or send a transaction.</p>
      <div className={styles.walletList}>{wallets.map(id => <button type="button" key={id} data-wallet-id={id} className={styles.walletOption}
        onClick={() => { if (selecting.current) return; selecting.current = true; onSelect(id); }}>
        <span aria-hidden="true" className={styles.walletInitial}>{walletLabel(id).slice(0, 1).toUpperCase()}</span>
        <span>{walletLabel(id)}</span><span aria-hidden="true">↗</span>
      </button>)}</div>
      {wallets.length === 0 && <p>No compatible wallet detected. Unlock or enable your wallet, then check this list again.</p>}
      <button type="button" className="text-link mt-6" onClick={onClose}>Cancel</button>
    </dialog>}
  </>;
}
