'use client'

import Link from 'next/link'
import React, { useState } from 'react'

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)

    setError(null)
    // The answer is the same whether the account exists or not (/api/password-reset).
    const res = await fetch('/api/password-reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    }).catch(() => null)
    if (res?.ok) setSubmitted(true)
    else setError(res?.status === 429 ? 'Za dużo prób. Spróbuj ponownie za 15 minut.' : 'Coś poszło nie tak. Spróbuj ponownie.')
    setLoading(false)
  }

  return (
    <section className="auth container py-20">
      <div className="max-w-md mx-auto">
        <h1 className="auth-title text-3xl font-bold mb-8">Resetuj hasło</h1>

        {submitted ? (
          <div className="auth-form">
            <p className="auth-success" role="status">
              Jeśli na ten adres jest konto, za chwilę dostaniesz link do ustawienia hasła. Nic nie przyszło? Zajrzyj do spamu albo napisz na bartek@devince.dev.
            </p>
            <p className="auth-links">
              <Link href="/login">Wróć do logowania</Link>
            </p>
          </div>
        ) : (
          <form className="auth-form" onSubmit={handleSubmit}>
            <div className="auth-field">
              <label className="auth-label" htmlFor="email">
                Email
              </label>
              <input
                className="auth-input"
                id="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            {error && (
              <p className="auth-error" role="alert">
                {error}
              </p>
            )}

            <button className="auth-submit" type="submit" disabled={loading}>
              {loading ? 'Wysyłanie...' : 'Wyślij link'}
            </button>

            <p className="auth-links">
              <Link href="/login">Wróć do logowania</Link>
            </p>
          </form>
        )}
      </div>
    </section>
  )
}
