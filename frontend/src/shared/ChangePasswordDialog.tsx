import * as React from 'react';
import { toast } from 'sonner';

import { NewPasswordFields } from '@/admin/NewPasswordFields';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label, PasswordInput } from '@/components/ui/fields';
import { ApiError, AuthRequiredError } from './api';
import type { useAuth } from './auth';

/*
 * An account changes its own password (password-change, section 6): the current password, the new one and its
 * confirmation. The backend ends the account's other sessions and gives this browser a new one, so the page
 * stays signed in. A refusal shows the route's message and empties the current password.
 */

/** The new password's length, as the route counts it. */
const MIN_CHARACTERS = 15;
/**
 * The most the route takes for either password. The fields stop there; they count UTF-16 units, which are never
 * fewer than the route's characters, so nothing typed or pasted goes past the route's limit.
 */
const MAX_CHARACTERS = 1024;
const TOO_SHORT = 'The new password needs at least 15 characters.';
const NOT_ACCEPTED = 'These passwords were not accepted. Check them and try again.';
const REQUEST_FAILED = 'The request failed. Check your connection and try again.';

type ChangePassword = ReturnType<typeof useAuth>['changePassword'];

export function ChangePasswordDialog({
  open,
  onOpenChange,
  username,
  changePassword,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Whose password it is, for a password manager. */
  username: string;
  changePassword: ChangePassword;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        {/* Mounted with the dialog, so every opening starts with empty fields. */}
        <ChangePasswordForm username={username} changePassword={changePassword} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ChangePasswordForm({ username, changePassword, onDone }: { username: string; changePassword: ChangePassword; onDone: () => void }) {
  const [current, setCurrent] = React.useState('');
  const [next, setNext] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const currentRef = React.useRef<HTMLInputElement>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    // The route counts characters; the field's own minimum counts UTF-16 units, which are more for some.
    if ([...next].length < MIN_CHARACTERS) {
      setError(TOO_SHORT);
      return;
    }
    setError('');
    setBusy(true);
    try {
      await changePassword(current, next);
    } catch (caught) {
      // After a 401 the page asks to sign in again; this dialog closes and does not come back by itself.
      if (caught instanceof AuthRequiredError) {
        onDone();
        return;
      }
      if (!(caught instanceof ApiError)) console.error(caught);
      // A 422 answers with what was sent, a password included, so its words are never shown.
      const words = caught instanceof ApiError ? (caught.status === 422 ? NOT_ACCEPTED : caught.message) : '';
      setError(words || REQUEST_FAILED);
      setCurrent('');
      setBusy(false);
      currentRef.current?.focus();
      return;
    }
    onDone();
    toast('Password changed', { description: 'Your other browsers were signed out. This one stays signed in.' });
  }

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle>Change password</DialogTitle>
        <DialogDescription>
          Changing your password signs you out in every other browser. This one stays signed in.
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        {/* Not shown: it tells a password manager whose password this is. */}
        <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="change-password-current">Current password</Label>
          <PasswordInput
            ref={currentRef}
            id="change-password-current"
            name="current-password"
            autoComplete="current-password"
            required
            maxLength={MAX_CHARACTERS}
            autoFocus
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
          />
        </div>
        <NewPasswordFields
          idPrefix="change-password-new"
          password={next}
          onPasswordChange={setNext}
          passwordLabel="New password, at least 15 characters"
          confirmationLabel="Confirm new password"
          minLength={MIN_CHARACTERS}
          maxLength={MAX_CHARACTERS}
        />
        <p role="status" aria-live="polite" className="m-0 min-h-5 text-[13px] text-destructive-soft-foreground">
          {error}
        </p>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? 'Changing…' : 'Change password'}</Button>
      </DialogFooter>
    </form>
  );
}
