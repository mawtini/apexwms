import React, { useState } from 'react';
import { KeyRound, Loader2, LogOut, ShieldAlert } from 'lucide-react';
import { UserProfile } from '../types/roles';
import { changeMyPassword } from '../services/api';

interface ForcePasswordChangeProps {
  user: UserProfile;
  /** Called after the new password is saved. */
  onDone: () => void;
  onLogout: () => void;
}

/**
 * Shown instead of ApexWMS when an Admin (or the reset-password command) gave this person a
 * temporary password. They must choose their own before they can use anything else; the server
 * refuses other requests until then.
 */
export const ForcePasswordChange: React.FC<ForcePasswordChangeProps> = ({ user, onDone, onLogout }) => {
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [error, setError] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (newPw.length < 8) return setError('The new password must be at least 8 characters.');
    if (newPw !== confirmPw) return setError('The two new passwords are not the same.');
    if (newPw === currentPw) return setError('Choose a password that is different from the temporary one.');
    setIsSaving(true);
    try {
      await changeMyPassword(currentPw, newPw);
      onDone();
    } catch (err: any) {
      setError(err.message || 'Could not change the password.');
    } finally {
      setIsSaving(false);
    }
  };

  const inputClass =
    'w-full bg-slate-50 border border-slate-300 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 focus:bg-white focus:outline-none focus:border-indigo-600';

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden">
        <div className="p-6 bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white flex items-center space-x-3">
          <div className="p-2.5 bg-amber-500/20 border border-amber-400/30 rounded-xl">
            <KeyRound className="w-6 h-6 text-amber-300" />
          </div>
          <div>
            <h1 className="text-lg font-extrabold">Choose a new password</h1>
            <p className="text-xs text-slate-300">Signed in as {user.name}</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <p className="text-sm text-slate-600 leading-relaxed">
            Your password was set by an administrator and is only temporary. Choose your own password to continue.
          </p>

          <div>
            <label htmlFor="fpc-current" className="block text-xs font-bold text-slate-700 mb-1">
              Temporary password
            </label>
            <input
              id="fpc-current"
              type="password"
              autoComplete="current-password"
              value={currentPw}
              onChange={(e) => setCurrentPw(e.target.value)}
              className={inputClass}
              autoFocus
              required
            />
          </div>
          <div>
            <label htmlFor="fpc-new" className="block text-xs font-bold text-slate-700 mb-1">
              New password (min. 8 characters)
            </label>
            <input
              id="fpc-new"
              type="password"
              autoComplete="new-password"
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
              className={inputClass}
              required
            />
          </div>
          <div>
            <label htmlFor="fpc-confirm" className="block text-xs font-bold text-slate-700 mb-1">
              New password again
            </label>
            <input
              id="fpc-confirm"
              type="password"
              autoComplete="new-password"
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
              className={inputClass}
              required
            />
          </div>

          {error && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 font-semibold flex items-start space-x-2">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={isSaving}
            className="w-full px-6 py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-extrabold rounded-xl shadow-md transition-all cursor-pointer disabled:opacity-60 flex items-center justify-center space-x-2 text-sm"
          >
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
            <span>{isSaving ? 'Saving...' : 'Save new password'}</span>
          </button>

          <button
            type="button"
            onClick={onLogout}
            className="w-full text-xs text-slate-500 hover:text-slate-700 flex items-center justify-center cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5 mr-1" /> Sign out
          </button>
        </form>
      </div>
    </div>
  );
};
