<script setup lang="ts">
import DefaultTheme from 'vitepress/theme';

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <!-- Instrument readout strip above the hero -->
    <template #home-hero-before>
      <div class="wv-catalogue">
        <span class="wv-tick">●</span>
        COPILOT AND CLAUDE CODE SPEND · INSTRUMENT · <em>local-first</em>
      </div>
    </template>

    <!-- Footnote under the feature plates -->
    <template #home-features-after>
      <p class="wv-plate-note">
        Reads the logs Copilot and Claude Code already write to your machine. No
        sign-in, and no network calls for your usage data.
      </p>
    </template>
  </Layout>
</template>
