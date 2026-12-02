-- Whether the mailbox still owes a message's card in the target's topic. Set
-- when the card's post is queued and cleared when the post starts. A card
-- queued after the daemon's shutdown began is not posted and stays owed, as
-- does one the daemon never reached. The next daemon posts owed cards when its
-- mailbox starts.
ALTER TABLE mailbox_messages ADD COLUMN card_owed INTEGER NOT NULL DEFAULT 0;
