import Link from "next/link";
import { login } from "@/app/auth-actions";
import GoogleButton from "@/app/_components/GoogleButton";
import SubmitButton from "@/app/_components/SubmitButton";

export default function LoginPage({ searchParams }: { searchParams: { error?: string } }) {
  return (
    <main className="authwrap">
      <div className="card-auth">
        <h1>Sign in</h1>
        <p className="muted">fin-integrity — merchant console</p>
        {searchParams.error && <p className="error">{searchParams.error}</p>}
        <form action={login}>
          <label>Email<input name="email" type="email" required autoComplete="email" /></label>
          <label>Password<input name="password" type="password" required autoComplete="current-password" /></label>
          <SubmitButton pendingText="Signing in…">Sign in</SubmitButton>
        </form>
        <GoogleButton />
        <p className="muted">No account? <Link href="/register">Create one</Link></p>
      </div>
    </main>
  );
}
