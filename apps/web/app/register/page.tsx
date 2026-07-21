import Link from "next/link";
import { register } from "@/app/auth-actions";
import GoogleButton from "@/app/_components/GoogleButton";
import SubmitButton from "@/app/_components/SubmitButton";

export default function RegisterPage({ searchParams }: { searchParams: { error?: string } }) {
  return (
    <main className="authwrap">
      <div className="card-auth">
        <h1>Create account</h1>
        <p className="muted">Start reconciling your payments against your ledger.</p>
        {searchParams.error && <p className="error">{searchParams.error}</p>}
        <form action={register}>
          <label>Email<input name="email" type="email" required autoComplete="email" /></label>
          <label>Password<input name="password" type="password" required minLength={6} autoComplete="new-password" /></label>
          <SubmitButton pendingText="Creating…">Create account</SubmitButton>
        </form>
        <GoogleButton />
        <p className="muted">Already have an account? <Link href="/login">Sign in</Link></p>
      </div>
    </main>
  );
}
