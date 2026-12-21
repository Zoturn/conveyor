# React rules

- Check existing components (and Storybook, if the project has it) before creating a new one; do not duplicate.
- If the project uses Storybook, new shared components get a story.
- Keep components small; move client-side state and logic into hooks (where the framework fetches data on the server, follow its rules for fetching).
- Test behaviour, not implementation details, with the project's own test tools (Testing Library if it is installed).
