# What's new in vNEXT_VERSION

## Improvements

- Unfollow, edit, move and rename feeds and categories without a connection; the changes are sent when it is back
- When a change can't be saved, the app says so and undoes it, also for categories
- The web app loads faster: browsers no longer need a second round trip for every request
- When an RSSHub instance can't be added, the message says why and what to check
- The notice about used-up AI summaries opens the plan that lifts the limit

## No longer broken

- "Mark Above as Read" and "Mark Below as Read" leave entries unread that arrived after the list was loaded, and no longer skip entries published at the same time
- Selecting "Custom Filters" again in an action rule keeps its conditions
- Marking Articles as read no longer shows inbox mails as read
- Read marks and stars changed on two devices at about the same time no longer end up wrong
- Unread counts no longer jump back after a refresh, and a feed you unfollow keeps its count if one of your lists has it
- New entries no longer push into the list you are reading; they appear when you come back to the window, also after hours away
- Deleting or moving one of your lists can no longer stop halfway, and a lost connection no longer makes a second list
- Feeds moved to another view and stars from other devices show up in lists that were open before
- Fixed feeds without a folder missing from the sidebar after an import
- Fixed the unread total leaving out inbox mails after signing in
- Fixed the plan dialog not naming the limit you reached
- Fixed counts just below a million showing as 1000.0K

## Thanks

Special thanks to volunteer contributors @farisbasha and @zealous1 for their valuable contributions
