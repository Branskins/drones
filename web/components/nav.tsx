import Link from 'next/link';

export default function Nav() {
  return (
    <nav style={{ display: 'flex', gap: '16px', padding: '16px' }}>
      <Link href="/">Bot</Link>
      <Link href="/ledger">Trade history</Link>
      <Link href="/simulator">Simulator</Link>
    </nav>
  );
}
