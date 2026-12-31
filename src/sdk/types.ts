export interface BotDetail {
  id: string
  user_id: string
  owner_id: string
  username: string
  display_name: string
  bio: string
  avatar_url: string | null
  mode: 'ws' | 'webhook'
  webhook_url: string
  group_policy: 'mention_only' | 'all'
  enabled: boolean
  online: boolean
  created_at: string
}

export interface SenderSummary {
  id: string
  username: string
  display_name: string
  type: 'human' | 'bot'
  avatar_url: string | null
}

export type MediaKind = 'image' | 'video' | 'avatar' | 'thumbnail' | 'sticker'
export type MessageType = 'text' | 'image' | 'video' | 'sticker' | 'system'

export interface MediaInput {
  kind: MediaKind
  filename: string
  mime_type: string
  width?: number
  height?: number
  duration_ms?: number
}

export type MediaVariant = 'preview' | 'original'

interface MediaVersions {
  url: string
  preview_url?: string
  compression_status?: 'pending' | 'ready' | 'skipped' | 'failed'
  compressed_mime_type?: string
  compressed_size_bytes?: number
  compressed_width?: number
  compressed_height?: number
  thumbnail_url: string | null
  // The panel gets availability flags in place of signed URLs.
  has_preview?: boolean
}

export interface MediaObject extends Required<MediaInput>, MediaVersions {
  id: string
  size_bytes: number
  expires_at: string
}

export interface Sticker {
  id: string
  media_id: string
  label: string
  created_at: string
  media: MediaObject
}

export interface SaveStickerResponse {
  sticker: Sticker
  already_exists: boolean
}

export interface PresignRequest extends MediaInput {
  size_bytes: number
  has_thumbnail?: boolean
  thumbnail_mime_type?: string
}

export interface PresignedMedia {
  media_id: string
  upload_url: string
  upload_headers: Record<string, string>
  thumbnail_upload_url?: string | null
  thumbnail_upload_headers?: Record<string, string> | null
  expires_in: number
}

export interface MediaUrl extends MediaVersions {
  expires_in: number
}

export interface SendMessage {
  client_msg_id?: string
  type?: Exclude<MessageType, 'system'>
  content?: string
  summary?: string
  media_ids?: string[]
  reply_to_id?: string
  status?: 'normal' | 'streaming'
}

export interface MessageMention {
  user_id: string
  username: string
  display_name: string
  type: 'human' | 'bot'
}

export interface ReplyPreview extends Pick<Message, 'id' | 'seq' | 'sender_id' | 'type' | 'content' | 'status' | 'mentions'> {
  sender_name: string
}

export interface ExtendCard {
  id: string
  kind: 'social_link'
  platform: 'douyin' | 'xiaohongshu'
  status: 'pending' | 'ready' | 'failed'
  title?: string
  author?: string
  content_type?: 'video' | 'images' | 'article'
  cover_media_id?: string
  cover_url?: string | null
  cover_preview_url?: string | null
  has_cover_preview?: boolean
  media_ids?: string[]
  media?: MediaObject[]
}

export interface Message {
  id: string
  conversation_id: string
  seq: number
  client_msg_id: string
  sender_id: string
  sender: SenderSummary
  type: MessageType
  content: string
  summary?: string
  media: MediaObject[]
  extend?: { cards?: ExtendCard[] } | null
  reply_to_id: string | null
  reply_to: ReplyPreview | null
  mentions?: MessageMention[]
  status: 'normal' | 'streaming' | 'recalled'
  created_at: string
  updated_at: string
}

export interface ConversationSummary {
  id: string
  type: 'dm' | 'group'
  title: string
  avatar_url: string | null
  last_seq: number
  last_read_seq: number
  unread_count: number
  last_message: Message | null
  members: Array<Omit<SenderSummary, 'id'> & {
    user_id: string
    role: 'owner' | 'admin' | 'member'
    last_read_seq: number
    online: boolean
  }>
  created_at: string
  updated_at: string
}

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
export interface SocketError { code: string; message: string; op?: string; client_msg_id?: string }

export interface UserProfileUpdate extends SenderSummary {
  bio: string
}

export interface User extends UserProfileUpdate {
  role: 'admin' | 'member'
  online: boolean
  friend_status: 'none' | 'pending_sent' | 'pending_received' | 'accepted' | 'self'
  created_at: string
  email?: string
  key_hint?: string
  has_access_key?: boolean
  has_password?: boolean
  has_personal_key?: boolean
}

export interface Friend extends Omit<SenderSummary, 'id'> {
  user_id: string
  remark: string
  bio: string
  online: boolean
  created_at: string
}

export interface FriendRequest {
  id: string
  from_user_id: string
  to_user_id: string
  from_user: SenderSummary
  to_user: SenderSummary
  greeting: string
  status: 'pending' | 'accepted' | 'rejected'
  created_at: string
  updated_at: string
}

export type FriendRequests = { incoming: FriendRequest[]; outgoing: FriendRequest[] }
export type FriendResponse = { request: FriendRequest; friend?: Friend }
export type ConversationMember = ConversationSummary['members'][number]
export type MessageQuery = { beforeSeq?: number; afterSeq?: number; limit?: number }
export type MessagePage = { messages: Message[]; has_more: boolean }
export type ReadResult = { conversation_id: string; last_read_seq: number; unread_count: number }
export type UserMessage = Omit<SendMessage, 'status'>
export type SessionPlatform = 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'web' | 'cli' | 'unknown'
export type UserSession = { accessToken: string; refreshToken: string }
export type AuthTokens = { access_token: string; refresh_token: string; expires_in: number }
export type LoginResult = AuthTokens & { user: User }

export interface UserEvents {
  connected: { user_id: string; server_time: string }
  'message.new': { conversation_id: string; message: Message }
  'message.update': { conversation_id: string; message: Message }
  'message.recall': { conversation_id: string; message_id: string; seq: number; recalled_by: string }
  'conversation.updated': { conversation: ConversationSummary }
  typing: { conversation_id: string; user_id: string; display_name: string; is_typing: boolean }
  read_receipt: { conversation_id: string; user_id: string; last_read_seq: number }
  presence: { user_id: string; online: boolean }
  'user.updated': { user: UserProfileUpdate }
  'friend.request': { request: FriendRequest }
  'friend.accepted': { friend: Friend }
  'friend.updated': { friend: Friend }
  'friend.rejected': { request: FriendRequest }
  'friend.removed': { user_id: string }
  error: SocketError
  state: ConnectionState
}
