import { defineStore } from 'pinia';
import type { Profile } from '@/types';
import { services, createLoadingState, setLoading, setSuccess, setError } from '@/services';
import type { ProfileData } from '@/services/ProfileService';
import { debug } from '@/utils/debug';

export const useProfileStore = defineStore('profile', {
  state: () => ({
    profile: null as Profile | null,
    profileFetched: false,
    /** Auth user id `profile` was fetched for, so a fetch is not repeated for the same account. */
    profileAuthUserId: null as string | null,
    /** Last fetch errored; the profile's existence is unknown, not absent. */
    profileFetchFailed: false,
    loadingState: createLoadingState<Profile>(),
  }),
  getters: {
    isProfileComplete: (state) => services.profiles.isProfileComplete(state.profile),
    isLoading: (state) => state.loadingState.loading,
    error: (state) => state.loadingState.error,
    // App data is keyed on profiles.id, not the Supabase auth user id.
    // Reactive for templates/computed; imperative code uses authContextService.
    profileId: (state): string | undefined => state.profile?.id,
  },
  actions: {
    async fetchProfile(userId: string, useCache = true) {
      try {
        debug.log('Fetching profile via ProfileService:', userId);
        this.loadingState = setLoading(this.loadingState);
        
        const profile = await services.profiles.fetchProfile(userId, useCache);
        
        if (profile) {
          this.profile = profile;
          this.loadingState = setSuccess(this.loadingState, profile);
        } else {
          this.profile = null;
          this.loadingState = setSuccess(this.loadingState, null);
        }
        this.profileFetched = true;
        // fetchProfile keys on profiles.id, not the auth user id, and replaces the loaded
        // profile. The old identity marker would then vouch for a profile it never fetched,
        // so clear it; ensureProfileByAuthUserId refetches instead of trusting it.
        this.profileAuthUserId = null;
        
        debug.log('Profile fetched via service layer');
      } catch (error: any) {
        debug.error('Error fetching profile via service:', error);
        this.profileFetched = true;
        this.loadingState = setError(this.loadingState, {
          code: error.code || 'FETCH_ERROR',
          message: error.message || 'Failed to fetch profile',
          details: error
        });
      }
    },

    async checkProfileCompletion(userId: string) {
      await this.fetchProfile(userId);
      if (!this.isProfileComplete) {
        throw new Error('Profile is not complete');
      }
    },

    async updateProfile(profileData: ProfileData) {
      try {
        debug.log('Updating profile via ProfileService:', profileData);
        this.loadingState = setLoading(this.loadingState);

        const updatedProfile = await services.profiles.updateProfile(profileData);
        
        this.profile = updatedProfile;
        this.loadingState = setSuccess(this.loadingState, updatedProfile);
        
        debug.log('Profile updated via service layer');
        return updatedProfile;
      } catch (error: any) {
        debug.error('Error updating profile via service:', error);
        this.loadingState = setError(this.loadingState, {
          code: error.code || 'UPDATE_ERROR', 
          message: error.message || 'Failed to update profile',
          details: error
        });
        throw error; // Re-throw to allow proper error handling in components
      }
    },

    async createProfile(profileData: Profile) {
      try {
        debug.log('Creating profile via ProfileService:', profileData.username);
        this.loadingState = setLoading(this.loadingState);

        const newProfile = await services.profiles.createProfile(profileData as any);
        
        this.profile = newProfile;
        this.loadingState = setSuccess(this.loadingState, newProfile);
        
        debug.log('Profile created via service layer');
        return newProfile;
      } catch (error: any) {
        debug.error('Error creating profile via service:', error);
        this.loadingState = setError(this.loadingState, {
          code: error.code || 'CREATE_ERROR',
          message: error.message || 'Failed to create profile', 
          details: error
        });
        throw error; // Re-throw to allow proper error handling in components
      }
    },

    async fetchProfileByAuthUserId(authUserId: string) {
      try {
        debug.log('Fetching profile by auth user ID via ProfileService:', authUserId);
        this.loadingState = setLoading(this.loadingState);

        const profile = await services.profiles.fetchProfileByAuthUserId(authUserId);
        
        this.profile = profile;
        this.loadingState = setSuccess(this.loadingState, profile);
        this.profileFetched = true;
        this.profileFetchFailed = false;
        this.profileAuthUserId = authUserId;
        
        debug.log('Profile fetched by auth user ID via service layer');
      } catch (error: any) {
        debug.error('Error fetching profile by auth user ID via service:', error);
        // Unfetched, so the next navigation retries.
        this.profileFetched = false;
        this.profileFetchFailed = true;
        this.loadingState = setError(this.loadingState, {
          code: error.code || 'FETCH_BY_AUTH_ERROR',
          message: error.message || 'Failed to fetch profile by auth user ID',
          details: error
        });
      }
    },

    /**
     * Fetches the profile only when the loaded one is not this account's. The auth user id is
     * checked, not just `profileFetched`: after an account change without a clear, a stale
     * profile from the previous user must not stand in for this one's.
     */
    async ensureProfileByAuthUserId(authUserId: string) {
      if (this.profileFetched && !this.profileFetchFailed && this.profileAuthUserId === authUserId) {
        return;
      }
      await this.fetchProfileByAuthUserId(authUserId);
    },

    clearError() {
      if (this.loadingState.error) {
        this.loadingState = {
          ...this.loadingState,
          error: null
        };
      }
    },

    clearProfile() {
      this.profile = null;
      this.profileFetched = false;
      this.profileAuthUserId = null;
      this.profileFetchFailed = false;
      this.loadingState = createLoadingState<Profile>();
    }
  },
});
