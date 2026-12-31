import type { CollectionConfig } from 'payload'

import { adminOnlyField } from '../../access/adminOnly'
import { APIError } from 'payload'
import type { CollectionBeforeOperationHook } from 'payload'
import { ACCESS_LINK_DAYS } from '../../utilities/purchaseOnboarding'

/**
 * Payload has no email adapter: its public POST /api/users/forgot-password would only
 * REPLACE the buyer's valid set-password token with one nobody receives (anyone knowing
 * the email could lock a buyer out). Only server code that delivers the token itself
 * (disableEmail: true: purchase webhook, claims, /api/password-reset) may mint one.
 */
export const blockUndeliverableReset: CollectionBeforeOperationHook = ({ args, operation }) => {
  if (operation === 'forgotPassword' && (args as { disableEmail?: boolean }).disableEmail !== true)
    throw new APIError('Password reset by email is not available.', 403)
  return args
}

export const Users: CollectionConfig = {
  slug: 'users',
  access: {
    admin: ({ req: { user } }) => Boolean(user?.roles?.includes('admin')),
    create: ({ req: { user } }) => Boolean(user?.roles?.includes('admin')),
    delete: ({ req: { user } }) => Boolean(user?.roles?.includes('admin')),
    read: ({ req: { user } }) => {
      if (!user) return false
      if (user.roles?.includes('admin')) return true
      return { id: { equals: user.id } }
    },
    update: ({ req: { user } }) => {
      if (!user) return false
      if (user.roles?.includes('admin')) return true
      return { id: { equals: user.id } }
    },
  },
  admin: {
    defaultColumns: ['name', 'email'],
    useAsTitle: 'name',
  },
  auth: {
    // The same token opens the account from the purchase/claim email. Payload's 1 h
    // default locked out anyone who opened it later.
    forgotPassword: { expiration: ACCESS_LINK_DAYS * 24 * 60 * 60 * 1000 },
    // Payload's 2 h logged a learner out in the middle of a lesson. Signing out and a
    // password reset still end the session on the server.
    tokenExpiration: 30 * 24 * 60 * 60,
    cookies: { secure: process.env.NODE_ENV === 'production' },
  },
  hooks: { beforeOperation: [blockUndeliverableReset] },
  fields: [
    { name: 'name', type: 'text' },
    {
      name: 'roles',
      type: 'select',
      hasMany: true,
      defaultValue: ['customer'],
      options: [
        { label: 'Admin', value: 'admin' },
        { label: 'Customer', value: 'customer' },
      ],
      access: { update: adminOnlyField },
    },
    {
      name: 'purchases',
      type: 'relationship',
      relationTo: 'program',
      hasMany: true,
      // Mass-assignment guard: only admins (or trusted server code via
      // overrideAccess, e.g. the Stripe webhook) may set/grant purchases.
      // Without this a logged-in customer could PATCH /api/users/{ownId}
      // with { purchases: [anyProgramId] } and self-grant any paid course.
      access: { update: adminOnlyField, create: adminOnlyField },
    },
  ],
  timestamps: true,
}
