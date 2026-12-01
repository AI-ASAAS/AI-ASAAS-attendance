import {
  type ChangeEvent, type ClipboardEvent, type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState,
} from 'react';
import { Button } from '../ui/Button';
import { kitText } from '../lib/i18n';
import { Icon } from '../ui/Icon';
import { AssistantFace, AssistantRobot, greeting } from './AssistantAvatar';
import { type PreparedImage, prepareImage } from './image';
import { Markdown } from './Markdown';

/** What is sent to the site's server: the latest messages of the conversation. */
export interface AssistantMessage {
  role: 'user' | 'assistant';
  content: string;
  /** A photo (JPEG data URL), on the latest question only. */
  image?: string;
}

/** The server's answer; `attachments` are anything the site renders under it (cards, links…). */
export interface AssistantAnswer {
  reply: string;
  attachments?: unknown[];
  /** The saved conversation this answer belongs to, when the site keeps conversations. */
  thread_id?: number | null;
}

export interface SavedChat {
  id: number;
  title: string;
  updated_at: string;
}

export interface SavedMessage {
  role: 'user' | 'assistant';
  content: string;
  had_image: boolean;
  attachments: unknown[];
}

/** Conversations the site's server keeps for the signed-in person. */
export interface AssistantHistory {
  list: () => Promise<SavedChat[]>;
  open: (id: number) => Promise<SavedMessage[]>;
  remove: (id: number) => Promise<void>;
}

export interface AssistantConfig {
  /** Calls the site's own endpoint, e.g. `(messages, threadId) => http.post('/assistant', { messages, thread_id })`. */
  ask: (messages: AssistantMessage[], threadId: number | null) => Promise<AssistantAnswer>;
  /** The signed-in person: the greeting uses the first name; the chat is kept per id. */
  user: { id: string; displayName: string };
  /** Shown in the header and on the launcher; defaults to "Asaas assistant" in the page language. */
  title?: string;
  subtitle?: string;
  /** Tappable first questions in the empty chat. */
  suggestions?: string[];
  intro?: string;
  placeholder?: string;
  disclaimer?: string;
  /** Lets the person attach a photo (a receipt, a screenshot, a document) to a question; it is shrunk before sending. */
  images?: boolean;
  /** Saved conversations: adds «past chats» to the header. */
  history?: AssistantHistory;
  /** Extra content for the empty chat's welcome (e.g. alerts), with a way to ask about them. */
  welcome?: (send: (question: string) => void) => ReactNode;
  /** Renders a site-specific attachment (e.g. a confirmation card) under the assistant's reply. */
  renderAttachment?: (attachment: unknown, index: number, threadId: number | null) => ReactNode;
}

interface Entry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: unknown[];
  /** The photo to send; in memory only, dropped once answered. */
  image?: string;
  /** A small copy to show in the bubble. */
  thumb?: string;
  hadImage?: boolean;
}

interface Kept {
  threadId: number | null;
  entries: Entry[];
}

/** Only the latest exchanges are sent: long threads make smaller models drift. */
const HISTORY_LIMIT = 8;
const MAX_QUESTION = 1500;
const storageKey = (userId: string) => `asaas-ui:assistant:${userId}`;

function load(key: string): Kept {
  try {
    const kept = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Kept | Entry[] | null;
    if (Array.isArray(kept)) return { threadId: null, entries: kept };
    return kept ?? { threadId: null, entries: [] };
  } catch {
    return { threadId: null, entries: [] };
  }
}

function save(key: string, kept: Kept) {
  try {
    // Photos are large: only their small copies are kept with the chat.
    sessionStorage.setItem(key, JSON.stringify({ ...kept, entries: kept.entries.map(({ image: _image, ...rest }) => rest) }));
  } catch {
    // Storage unavailable (private mode) or full: the chat is simply not kept on reload.
  }
}

const newId = () => crypto.randomUUID();

function chatDate(iso: string) {
  const english = document.documentElement.lang.startsWith('en');
  return new Intl.DateTimeFormat(english ? 'en-GB' : 'ar-u-nu-latn', {
    day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  }).format(new Date(iso));
}

/** The conversation: header, scrolling thread and composer, sized by its container. */
export function AssistantPanel({ config, onClose }: { config: AssistantConfig; onClose: () => void }) {
  const { ask, user, title = kitText('assistantTitle'), subtitle = kitText('assistantSubtitle'), suggestions = [] } = config;
  const key = storageKey(user.id);
  const [kept] = useState(() => load(key));
  const [entries, setEntries] = useState<Entry[]>(kept.entries);
  const [threadId, setThreadId] = useState<number | null>(kept.threadId);
  const [draft, setDraft] = useState('');
  const [photo, setPhoto] = useState<PreparedImage | null>(null);
  const [photoError, setPhotoError] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'chat' | 'history'>('chat');
  const threadRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => save(key, { threadId, entries }), [key, threadId, entries]);
  useEffect(() => {
    if (view === 'chat') inputRef.current?.focus();
  }, [view]);
  useEffect(() => {
    // An empty chat stays at the top, where the robot greets the user.
    const thread = threadRef.current;
    if (entries.length > 0) thread?.scrollTo({ top: thread.scrollHeight, behavior: 'smooth' });
  }, [entries.length, pending, view]);

  const request = async (history: Entry[], thread: number | null) => {
    setPending(true);
    setError(null);
    const recent = history.slice(-HISTORY_LIMIT);
    const last = recent.length - 1;
    try {
      const answer = await ask(
        recent.map(({ role, content, image }, i) => ({ role, content, ...(i === last && image ? { image } : {}) })),
        thread,
      );
      setThreadId(answer.thread_id ?? thread);
      setEntries((current) => [
        // The photo has been read: keep only its small copy.
        ...current.map((e) => (e.image ? { ...e, image: undefined } : e)),
        { id: newId(), role: 'assistant', content: answer.reply, attachments: answer.attachments },
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : kitText('assistantError'));
    } finally {
      setPending(false);
    }
  };

  const send = (text: string) => {
    const question = text.trim() || (photo ? kitText('assistantImageQuestion') : '');
    if (!question || pending) return;
    const entry: Entry = {
      id: newId(), role: 'user', content: question,
      ...(photo ? { image: photo.full, thumb: photo.thumb, hadImage: true } : {}),
    };
    const next = [...entries, entry];
    setEntries(next);
    setDraft('');
    setPhoto(null);
    void request(next, threadId);
  };

  const reset = () => {
    setEntries([]);
    setThreadId(null);
    setPhoto(null);
    setError(null);
    setView('chat');
  };

  const openSaved = (id: number, messages: SavedMessage[]) => {
    setEntries(messages.map((m) => ({
      id: newId(), role: m.role, content: m.content, attachments: m.attachments, hadImage: m.had_image,
    })));
    setThreadId(id);
    setError(null);
    setView('chat');
  };

  const pick = async (file: File | null | undefined) => {
    if (!file) return;
    setPhotoError(false);
    try {
      setPhoto(await prepareImage(file));
      inputRef.current?.focus();
    } catch {
      setPhoto(null);
      setPhotoError(true);
    }
  };

  const onFile = (e: ChangeEvent<HTMLInputElement>) => {
    void pick(e.target.files?.[0]);
    e.target.value = ''; // the same photo can be chosen again
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!config.images) return;
    const file = Array.from(e.clipboardData.files).find((f) => f.type.startsWith('image/'));
    if (file) {
      e.preventDefault();
      void pick(file);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send(draft);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send(draft);
    }
  };

  const lastIsUnanswered = entries.at(-1)?.role === 'user';

  return (
    <>
      <header className="assistant-panel__head">
        <AssistantFace mood="smile" />
        <div className="assistant-panel__title">
          <h2>{title}</h2>
          <p>{subtitle}</p>
        </div>
        {config.history && (
          <Button
            variant="ghost" size="sm" icon="clock" label={kitText('assistantHistory')} disabled={pending}
            aria-pressed={view === 'history'} onClick={() => setView(view === 'history' ? 'chat' : 'history')}
          />
        )}
        {entries.length > 0 && <Button variant="ghost" size="sm" icon="plus" label={kitText('assistantNewChat')} onClick={reset} disabled={pending} />}
        <Button variant="ghost" size="sm" icon="close" label={kitText('close')} onClick={onClose} />
      </header>

      {view === 'history' && config.history ? (
        <ChatHistory history={config.history} current={threadId} onOpen={openSaved} onBack={() => setView('chat')} onRemoved={(id) => id === threadId && reset()} />
      ) : (
        <>
          <div ref={threadRef} className="assistant-panel__thread" aria-live="polite">
            {entries.length === 0 && (
              <div className="assistant-welcome">
                <AssistantRobot className="assistant-welcome__robot" />
                <h3>{greeting(user.displayName)}</h3>
                <p className="assistant-welcome__lead">{kitText('assistantLead')}</p>
                {config.intro && <p>{config.intro}</p>}
                {config.welcome?.(send)}
                {suggestions.length > 0 && (
                  <div className="assistant-welcome__suggestions">
                    {suggestions.map((s) => (
                      <button key={s} type="button" className="chip" onClick={() => send(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {entries.map((entry) => (
              <div key={entry.id} className={`bubble bubble--${entry.role}`}>
                {entry.role === 'assistant' && <AssistantFace size="sm" mood={entry.attachments?.length ? 'celebrate' : 'happy'} />}
                <div className="bubble__body">
                  {entry.thumb ? (
                    <img className="bubble__photo" src={entry.thumb} alt={kitText('assistantPhoto')} />
                  ) : entry.hadImage && (
                    <span className="bubble__photo-note"><Icon name="image" />{kitText('assistantPhoto')}</span>
                  )}
                  <div className="bubble__text">{entry.role === 'assistant' ? <Markdown text={entry.content} /> : entry.content}</div>
                  {config.renderAttachment && entry.attachments?.map((a, i) => <div key={i}>{config.renderAttachment!(a, i, threadId)}</div>)}
                </div>
              </div>
            ))}

            {pending && (
              <div className="bubble bubble--assistant">
                <AssistantFace size="sm" mood="waiting" />
                <span className="typing" role="status" aria-label={kitText('assistantTyping')}>
                  <i />
                  <i />
                  <i />
                </span>
              </div>
            )}

            {error && lastIsUnanswered && (
              <div className="assistant-error" role="alert">
                <Icon name="alert" />
                <span>{error}</span>
                <Button variant="glass" size="sm" onClick={() => request(entries, threadId)}>
                  {kitText('retry')}
                </Button>
              </div>
            )}
          </div>

          {(photo || photoError) && (
            <div className="composer-photo">
              {photo ? (
                <>
                  <img src={photo.thumb} alt={kitText('assistantPhoto')} />
                  <span className="composer-photo__name">{kitText('assistantPhoto')}</span>
                  <Button variant="ghost" size="sm" icon="close" label={kitText('assistantRemoveImage')} onClick={() => setPhoto(null)} />
                </>
              ) : (
                <p className="composer-photo__error" role="alert"><Icon name="alert" />{kitText('assistantImageError')}</p>
              )}
            </div>
          )}
          <form className="composer" onSubmit={onSubmit}>
            {config.images && (
              <>
                <input ref={fileRef} type="file" accept="image/*" hidden onChange={onFile} />
                <Button
                  variant="ghost" icon="image" label={kitText('assistantAttach')} className="composer__attach"
                  disabled={pending} onClick={() => fileRef.current?.click()}
                />
              </>
            )}
            <textarea
              ref={inputRef}
              className="composer__input"
              rows={1}
              value={draft}
              maxLength={MAX_QUESTION}
              placeholder={config.placeholder ?? kitText('assistantPlaceholder')}
              aria-label={kitText('assistantInput')}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
            />
            <Button
              type="submit" variant="primary" icon="send" label={kitText('assistantSend')} className="composer__send"
              disabled={(!draft.trim() && !photo) || pending}
            />
          </form>
        </>
      )}
      <p className="assistant-panel__disclaimer">{config.disclaimer ?? kitText('assistantDisclaimer')}</p>
    </>
  );
}

/** The person's saved conversations, latest first; open one to continue it. */
function ChatHistory({ history, current, onOpen, onBack, onRemoved }: {
  history: AssistantHistory;
  current: number | null;
  onOpen: (id: number, messages: SavedMessage[]) => void;
  onBack: () => void;
  onRemoved: (id: number) => void;
}) {
  const [chats, setChats] = useState<SavedChat[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<number | null>(null);

  const load = () => {
    history.list().then(setChats, () => setFailed(true));
  };
  const refresh = () => {
    setFailed(false);
    load();
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the list opens
  useEffect(load, []);

  const open = async (id: number) => {
    setBusy(id);
    setFailed(false);
    try {
      onOpen(id, await history.open(id));
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (id: number) => {
    if (confirming !== id) {
      setConfirming(id);
      return;
    }
    setBusy(id);
    try {
      await history.remove(id);
      setChats((list) => list?.filter((c) => c.id !== id) ?? null);
      onRemoved(id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  };

  return (
    <div className="assistant-panel__thread assistant-history">
      <div className="assistant-history__head">
        <Button variant="ghost" size="sm" icon="chevronRight" onClick={onBack}>{kitText('assistantBack')}</Button>
      </div>
      <h3 className="assistant-history__title">{kitText('assistantHistory')}</h3>
      {failed && (
        <div className="assistant-error" role="alert">
          <Icon name="alert" />
          <span>{kitText('assistantHistoryError')}</span>
          <Button variant="glass" size="sm" onClick={refresh}>{kitText('retry')}</Button>
        </div>
      )}
      {chats === null && !failed && (
        <span className="typing" role="status" aria-label={kitText('loading')}><i /><i /><i /></span>
      )}
      {chats?.length === 0 && <p className="assistant-history__empty">{kitText('assistantHistoryEmpty')}</p>}
      {chats && chats.length > 0 && (
        <ul className="assistant-history__list">
          {chats.map((chat) => (
            <li key={chat.id} className="assistant-history__item" data-current={chat.id === current || undefined}>
              <button type="button" className="assistant-history__open" disabled={busy !== null} onClick={() => void open(chat.id)}>
                <span className="assistant-history__name">{chat.title}</span>
                <span className="assistant-history__date">{chatDate(chat.updated_at)}</span>
              </button>
              {confirming === chat.id ? (
                <Button variant="danger" size="sm" disabled={busy !== null} onClick={() => void remove(chat.id)} onBlur={() => setConfirming(null)}>
                  {kitText('delete')}
                </Button>
              ) : (
                <Button variant="ghost" size="sm" icon="trash" label={kitText('assistantDeleteChat')} disabled={busy !== null} onClick={() => void remove(chat.id)} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
