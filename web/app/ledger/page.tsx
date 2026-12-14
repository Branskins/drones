import Ledgers from '@/components/ledger';
import Nav from '@/components/nav';

export default function LedgerPage() {
  return (
    <div>
      <Nav />
      <p style={{ padding: '0 16px 16px' }}>
        Read-only. This list is built from Kraken&apos;s history, so it can include lots the bot
        manages or has already sold. The Bot page shows the bot&apos;s own records.
      </p>
      <Ledgers />
    </div>
  );
}
