import nextVitals from 'eslint-config-next/core-web-vitals';

const config = [
  {
    ignores: ['lumimuse_flutter/**', '.tmp-tests/**', '.claude/worktrees/**'],
  },
  ...nextVitals,
  {
    files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
    rules: {
      'jsx-a11y/label-has-associated-control': ['error', { depth: 3 }],
    },
  },
  {
    files: ['src/app/layout.tsx'],
    rules: {
      '@next/next/no-page-custom-font': 'off',
    },
  },
  {
    files: [
      'src/components/characters/CharacterIdentityTab.tsx',
      'src/components/ui/ComposerActions.tsx',
      'src/components/chat/ChatView.tsx',
      'src/components/chat/ImageGenPanel.tsx',
      'src/components/chat/MessageBubble.tsx',
      'src/components/sidebar/CharacterList.tsx',
      'src/components/sidebar/CharacterGroupEditor.tsx',
    ],
    rules: {
      '@next/next/no-img-element': 'off',
    },
  },
];

export default config;
